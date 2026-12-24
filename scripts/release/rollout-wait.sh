#!/bin/sh
# Waits until every sns worker pod runs the freshly pinned images.
# Usage: rollout-wait.sh WORKER_DIGEST BROWSER_DIGEST [RENDER_DIGEST]   (sha256:...)
# Needs in-cluster kubectl (service account with get/list on pods and statefulsets in namespace sns).
# The expected count is the replicas of every StatefulSet running a worker image, so a rollout whose old pod is
# still terminating (and whose new pod does not exist yet) keeps the wait open. StatefulSets at 0 are skipped.
# Env overrides (tests): ROLLOUT_TIMEOUT_SECONDS (default 1920), ROLLOUT_INTERVAL_SECONDS (default 15).
# The default outlasts the longest pod grace (1860 s, sns-review-generate), so a drained rollout is
# reported as rolled out rather than as a timeout.
set -eu

[ "$#" -eq 2 ] || [ "$#" -eq 3 ] || { echo "usage: rollout-wait.sh WORKER_DIGEST BROWSER_DIGEST [RENDER_DIGEST]" >&2; exit 2; }
worker=$1
browser=$2
render=${3:-}
case "$worker$browser" in *sha256:*sha256:*) ;; *) echo "digests must look like sha256:..." >&2; exit 2 ;; esac
if [ -n "$render" ]; then
  case "$render" in sha256:*) ;; *) echo "digests must look like sha256:..." >&2; exit 2 ;; esac
fi
timeout=${ROLLOUT_TIMEOUT_SECONDS:-1920}
interval=${ROLLOUT_INTERVAL_SECONDS:-15}

# One line per pod: name|container images|initContainer images|phase|ready flags|container imageIDs|initContainer imageIDs|deletionTimestamp|ownerKind
check() {
  # A failed read is reported and retried on the next interval rather than counted as zero pods.
  if ! pods=$(kubectl -n sns get pods -o jsonpath='{range .items[*]}{.metadata.name}|{range .spec.containers[*]}{.image},{end}|{range .spec.initContainers[*]}{.image},{end}|{.status.phase}|{range .status.containerStatuses[*]}{.ready},{end}|{range .status.containerStatuses[*]}{.imageID},{end}|{range .status.initContainerStatuses[*]}{.imageID},{end}|{.metadata.deletionTimestamp}|{.metadata.ownerReferences[0].kind}{"\n"}{end}' 2>&1); then
    echo "rollout-wait: kubectl failed: $(printf '%s' "$pods" | head -c 300)" >&2
    echo "0 0"
    return
  fi
  if ! statefulsets=$(kubectl -n sns get statefulsets -o jsonpath='{range .items[*]}{.spec.replicas}|{range .spec.template.spec.containers[*]}{.image},{end}|{range .spec.template.spec.initContainers[*]}{.image},{end}{"\n"}{end}' 2>&1); then
    echo "rollout-wait: kubectl failed: $(printf '%s' "$statefulsets" | head -c 300)" >&2
    echo "0 0"
    return
  fi
  desired=$(printf '%s\n' "$statefulsets" | awk -F'|' -v r="$render" '
    function base(i) { sub(/@.*/, "", i); sub(/:[^\/]*$/, "", i); return i }
    function has_worker(list,   a, m, k, b) {
      m = split(list, a, ",")
      for (k = 1; k <= m; k++) {
        if (a[k] == "") continue
        b = base(a[k])
        if (b == "ghcr.io/jclee941/sns/worker" || b == "ghcr.io/jclee941/sns/browser-worker" || (r != "" && b == "ghcr.io/jclee941/sns/render-worker")) return 1
      }
      return 0
    }
    has_worker($2) || has_worker($3) { n += $1 }
    END { print n + 0 }')
  printf '%s\n' "$pods" |
    awk -F'|' -v w="$worker" -v b="$browser" -v r="$render" -v desired="$desired" '
      function base(i) { sub(/@.*/, "", i); sub(/:[^\/]*$/, "", i); return i }
      function endswith(s, t) { return length(s) >= length(t) && substr(s, length(s) - length(t) + 1) == t }
      function non_empty_split(list, out,   raw, m, k, c) {
        m = split(list, raw, ",")
        c = 0
        for (k = 1; k <= m; k++) if (raw[k] != "") out[++c] = raw[k]
        return c
      }
      function want_for(img,   x) {
        x = base(img)
        if (x == "ghcr.io/jclee941/sns/worker") return w
        if (x == "ghcr.io/jclee941/sns/browser-worker") return b
        if (r != "" && x == "ghcr.io/jclee941/sns/render-worker") return r
        return ""
      }
      function group_has_worker(spec_list,   specs, ns, k) {
        ns = non_empty_split(spec_list, specs)
        for (k = 1; k <= ns; k++) if (want_for(specs[k]) != "") return 1
        return 0
      }
      function group_ok(spec_list, id_list,   specs, ids, used, ns, ni, k, j, want, matched) {
        ns = non_empty_split(spec_list, specs)
        ni = non_empty_split(id_list, ids)
        if (ns != ni) return 0
        for (k = 1; k <= ns; k++) {
          want = want_for(specs[k])
          if (want == "") continue
          matched = 0
          for (j = 1; j <= ni; j++) {
            if (!used[j] && endswith(ids[j], want)) { used[j] = 1; matched = 1; break }
          }
          if (!matched) return 0
        }
        return 1
      }
      # Only live pods managed by a StatefulSet count; Completed/Failed Job pods (e.g. deploy-samples) do not.
      $8 != "" || $9 != "StatefulSet" { next }
      !group_has_worker($2) && !group_has_worker($3) { next }
      {
        n++
        if ($4 == "Running" && $5 != "" && $5 !~ /false/ && group_ok($2, $6) && group_ok($3, $7)) ok++
        else lag = lag " " $1
      }
      END { if (desired > n) { lag = lag " missing:" (desired - n); n = desired }; printf "%d %d%s\n", ok, n, lag }'
}

elapsed=0
last_status=""
while :; do
  result=$(check)
  set -- $result
  ok=$1
  total=$2
  shift 2
  if [ "$total" -gt 0 ] && [ "$ok" -eq "$total" ]; then
    echo "ROLLED_OUT $ok/$total"
    exit 0
  fi
  status="$ok/$total $*"
  if [ "$status" != "$last_status" ]; then
    echo "ROLLOUT_WAIT $ok/$total lagging: $*"
    last_status=$status
  fi
  if [ "$elapsed" -ge "$timeout" ]; then
    echo "ROLLOUT_TIMEOUT $ok/$total lagging: $*"
    exit 1
  fi
  sleep "$interval"
  elapsed=$((elapsed + interval))
  set -- "$worker" "$browser" "$render"
done
