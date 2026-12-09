package erpc

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/erpc/erpc/common"
	"github.com/jackc/pgx/v5"
)

// Probe historical state near the beginning of each indexed range.
var releaseProbeBlocks = map[int]int{
	1: 13674068, 10: 98531613, 42161: 85886461, 8453: 13204824,
	80094: 780011, 4663: 4758, 11155111: 6577288, 421614: 273448345, 84532: 21445237,
}

var releaseProbe = struct {
	sync.Mutex
	ready  bool
	result chan string
}{}

var balanceQuantity = regexp.MustCompile(`^0x(0|[1-9a-fA-F][0-9a-fA-F]*)$`)

type historicalProbeResult uint8

const (
	probeFailed historicalProbeResult = iota
	probeReady
	probeThrottled
	probeTransient
)

func (s *HttpServer) handleReleaseHealth(w http.ResponseWriter) {
	if s.draining.Load() || !releaseProbe.TryLock() {
		http.Error(w, "cache deployment not ready", http.StatusServiceUnavailable)
		return
	}
	defer releaseProbe.Unlock()
	if !releaseProbe.ready {
		if releaseProbe.result == nil {
			// One bounded activation pass outlives individual Railway HTTP probes.
			// At one RPC per second, even a healthy pass needs multiple windows.
			result := make(chan string, 1)
			releaseProbe.result = result
			go func() { result <- s.probeRelease() }()
		}
		select {
		case failure := <-releaseProbe.result:
			releaseProbe.result = nil
			if failure != "" {
				http.Error(w, failure, http.StatusServiceUnavailable)
				return
			}
		default:
			http.Error(w, "cache release checks pending", http.StatusServiceUnavailable)
			return
		}
	}
	if s.draining.Load() {
		http.Error(w, "cache deployment not ready", http.StatusServiceUnavailable)
		return
	}
	releaseProbe.ready = true
	w.WriteHeader(http.StatusNoContent)
}

func (s *HttpServer) probeRelease() string {
	// Leave time for Railway to observe completion within its 300s startup
	// health-check window, including at the minimum RPC budget.
	ctx, cancel := context.WithTimeout(context.Background(), 240*time.Second)
	defer cancel()
	if !probeCacheDatabase(ctx) {
		return "cache database check failed"
	}
	// eRPC asynchronously prepares networks by querying each upstream's chain
	// ID. Give those native bootstraps the shared credits before starting our
	// own historical calls. Observing the registry does not consume credits.
	project, err := s.erpc.GetProject("pv")
	if err != nil {
		return "cache historical RPC check failed"
	}
	for {
		prepared := make(map[string]bool)
		for _, network := range project.GetNetworks() {
			prepared[network.Id()] = true
		}
		ready := true
		for chain := range releaseProbeBlocks {
			if !prepared[fmt.Sprintf("evm:%d", chain)] {
				ready = false
			}
		}
		if ready {
			break
		}
		select {
		case <-ctx.Done():
			return "cache historical RPC check failed"
		case <-time.After(time.Second):
		}
	}
	// Match eRPC's configured network timeout (including its upstream retry).
	// The request context also bounds every call by the remaining pass time.
	client := http.Client{Timeout: 45 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error {
		return http.ErrUseLastResponse
	}}
	for chain, block := range releaseProbeBlocks {
		transientFailures := 0
		for {
			// Pace all probes, even at the minimum supported RPC budget (1/s).
			// Other traffic, including pollers, can consume that budget first.
			select {
			case <-ctx.Done():
				return "cache historical RPC check failed"
			case <-time.After(time.Second):
			}
			result := probeHistoricalBalance(ctx, &client, chain, block)
			if result == probeReady {
				break
			}
			if result == probeTransient {
				transientFailures++
			}
			if result == probeFailed || transientFailures >= 3 {
				return "cache historical RPC check failed"
			}
		}
	}
	// Storage may have become unwritable during the historical checks.
	if !probeCacheDatabase(ctx) {
		return "cache database check failed"
	}
	return ""
}

func probeCacheDatabase(parent context.Context) bool {
	ctx, cancel := context.WithTimeout(parent, 4*time.Second)
	defer cancel()
	connection, err := pgx.Connect(ctx, strings.TrimSpace(os.Getenv("RPC_CACHE_DATABASE_URL")))
	if err != nil {
		return false
	}
	defer connection.Close(ctx)

	// The eRPC connector keys rows by (partition_key, range_key). Create a
	// randomly keyed row outside the evm:* namespace before exercising an
	// upsert on that same probe-owned row. Both writes must commit and read back.
	const partition = "pv-release-health"
	nonce := make([]byte, 16)
	if _, err := rand.Read(nonce); err != nil {
		return false
	}
	key := fmt.Sprintf("%x", nonce)
	updated := append([]byte{1}, nonce...)
	inserted, err := connection.Exec(ctx, `INSERT INTO rpc_cache (partition_key, range_key, value, expires_at)
		VALUES ($1, $2, $3, now() + interval '5 minutes')`, partition, key, nonce)
	if err != nil || inserted.RowsAffected() != 1 {
		return false
	}
	// Even if the read times out, try to remove only our row. The native
	// cache TTL cleanup handles a probe interrupted before deletion.
	defer func() {
		cleanup, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		_, _ = connection.Exec(cleanup, `DELETE FROM rpc_cache WHERE partition_key = $1 AND range_key = $2 AND (value = $3 OR value = $4)`, partition, key, nonce, updated)
	}()
	readBack := func(value []byte) bool {
		var persisted bool
		err := connection.QueryRow(ctx, `SELECT value = $3 AND expires_at > now()
			FROM rpc_cache WHERE partition_key = $1 AND range_key = $2`, partition, key, value).Scan(&persisted)
		return err == nil && persisted
	}
	if !readBack(nonce) {
		return false
	}
	upserted, err := connection.Exec(ctx, `INSERT INTO rpc_cache (partition_key, range_key, value, expires_at)
		VALUES ($1, $2, $3, now() + interval '5 minutes')
		ON CONFLICT (partition_key, range_key) DO UPDATE
		SET value = EXCLUDED.value, expires_at = EXCLUDED.expires_at`, partition, key, updated)
	return err == nil && upserted.RowsAffected() == 1 && readBack(updated)
}

func probeHistoricalBalance(ctx context.Context, client *http.Client, chain, block int) historicalProbeResult {
	url := fmt.Sprintf("http://[::1]:4000/pv/evm/%d", chain)
	body := fmt.Sprintf(`{"jsonrpc":"2.0","id":1,"method":"eth_getBalance","params":["0x000000000000000000000000000000000000dEaD","0x%x"]}`, block)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, url, strings.NewReader(body))
	if err != nil {
		return probeFailed
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-ERPC-Skip-Cache-Read", "true")
	response, err := client.Do(req)
	if err != nil {
		return probeTransient
	}
	defer response.Body.Close()
	if response.StatusCode == http.StatusTooManyRequests {
		return probeThrottled
	}
	if response.StatusCode >= 500 {
		return probeTransient
	}
	var reply struct {
		JSONRPC string          `json:"jsonrpc"`
		ID      int             `json:"id"`
		Result  string          `json:"result"`
		Error   json.RawMessage `json:"error"`
	}
	if json.NewDecoder(io.LimitReader(response.Body, 4096)).Decode(&reply) != nil ||
		reply.JSONRPC != "2.0" || reply.ID != 1 {
		return probeFailed
	}
	if len(reply.Error) != 0 {
		var rpcError struct {
			Code common.JsonRpcErrorNumber `json:"code"`
		}
		// Native eRPC's capacity error can also be a JSON-RPC response.
		// Generic server/timeout errors can be transient during bootstrapping.
		if json.Unmarshal(reply.Error, &rpcError) != nil {
			return probeFailed
		}
		switch rpcError.Code {
		case common.JsonRpcErrorCapacityExceeded:
			return probeThrottled
		case common.JsonRpcErrorNodeTimeout, common.JsonRpcErrorServerSideException:
			return probeTransient
		default:
			return probeFailed
		}
	}
	if response.StatusCode == http.StatusOK && balanceQuantity.MatchString(reply.Result) {
		return probeReady
	}
	return probeFailed
}
