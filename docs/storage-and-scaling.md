# Storage and scaling

The orchestrator keeps run state. Sandbox pods keep git worktrees on a persistent volume. The sandbox `NetworkPolicy` is on by default. The chart does not attach a `NetworkPolicy` to the orchestrator.

![Orchestrator store, sandbox replicas, and sandbox network policy](./images/storage-and-scaling.excalidraw.svg)

## Postgres and the memory store

`store.type` defaults to `memory`. The chart then omits `ORCHESTRATOR_STORE`, and the process default is `memory`. Run keys, patches, consumed grant ids, and workspace records live in that process. They are dropped when the pod restarts. Use one orchestrator replica with this store.

`store.type: postgres` sets `ORCHESTRATOR_STORE=postgres` and fills `DATABASE_URL` from `store.postgres.existingSecret` (key `store.postgres.key`, default `DATABASE_URL`). The orchestrator creates its tables on startup. This store is what you use when the orchestrator should survive a restart, and it is required when `orchestrator.replicas` is greater than 1. The chart rejects `orchestrator.replicas` greater than 1 with any other store, and it rejects `postgres` without `store.postgres.existingSecret`.

## Replicas and sandboxes

`orchestrator.replicas` defaults to `1`.

`sandbox.replicas` defaults to `1`. Replica `N` polls task queue `agent-sandbox-N` (the first pod is `agent-sandbox-0`). Each pod mounts a PersistentVolumeClaim at `/workspace`. `sandbox.persistence.size` defaults to `10Gi`. `sandbox.persistence.storageClass` defaults to empty, which selects the cluster default. Resource requests default to cpu `1` and memory `1Gi`, and limits to cpu `2` and memory `4Gi`.

`SANDBOX_MAX_SHARDS` defaults to `32`. The orchestrator probes `agent-sandbox-<N>` task queues up to that bound when it looks for a live sandbox. Set it with `orchestrator.extraEnv` when you run more sandboxes than the default bound. The chart has no value for it.

`HEARTBEAT_MS` defaults to `30000`. The sandbox emits Temporal activity heartbeats on that interval during workspace preparation, the agent round, and verification. Set it with `sandbox.extraEnv`. The chart has no value for it.

## Sandbox network policy

`networkPolicy.enabled` defaults to `true`. The policy selects sandbox pods, sets policy types Egress and Ingress, and sets `ingress` to an empty list, so ingress is denied.

Egress allows:

| Destination | Port | Default |
|---|---|---|
| DNS, any address | UDP and TCP 53 | Always, when the policy is enabled |
| Temporal peers | TCP `networkPolicy.temporalPort` | Peers `[{ namespaceSelector: {} }]`, port `7233` |
| Orchestrator pods of this release | TCP 8080 | The proxy port |
| Public HTTPS | TCP 443 to `0.0.0.0/0` | Except `networkPolicy.httpsExcept` |

`networkPolicy.httpsExcept` defaults to `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, and `169.254.0.0/16`. Narrow `networkPolicy.temporalPeers` to the namespace that runs Temporal when the default (any namespace) is too wide. See [Install on Kubernetes](./install-kubernetes.md#7-network).

`admissionPolicy.enabled` defaults to `false`. When `true`, it installs a `ValidatingAdmissionPolicy` that rejects `LoadBalancer` and `NodePort` Services and Services with `externalIPs`. It needs cluster admin and Kubernetes 1.30 or newer.

## Settings

| Setting | Default | Reference |
|---|---|---|
| `ORCHESTRATOR_STORE` | `memory` | [Configuration reference](./configuration.md#environment-variables) |
| `DATABASE_URL` | Required when the store is `postgres` | [Configuration reference](./configuration.md#environment-variables) |
| `SANDBOX_MAX_SHARDS` | `32` | [Configuration reference](./configuration.md#environment-variables) |
| `HEARTBEAT_MS` | `30000` | [Configuration reference](./configuration.md#environment-variables) |
| `store.type` | `memory` | [Helm chart values](./configuration.md#helm-chart-values-mapping) |
| `orchestrator.replicas` | `1` | [Helm chart values](./configuration.md#helm-chart-values-mapping) |
| `sandbox.replicas` | `1` | [Helm chart values](./configuration.md#helm-chart-values-mapping) |
| `sandbox.resources.requests.cpu` | `1` | [Helm chart values](./configuration.md#helm-chart-values-mapping) |
| `sandbox.resources.requests.memory` | `1Gi` | [Helm chart values](./configuration.md#helm-chart-values-mapping) |
| `sandbox.persistence.size` | `10Gi` | [Helm chart values](./configuration.md#helm-chart-values-mapping) |
| `networkPolicy.enabled` | `true` | [Helm chart values](./configuration.md#helm-chart-values-mapping) |
| `networkPolicy.temporalPeers` | `[{ namespaceSelector: {} }]` | [Helm chart values](./configuration.md#helm-chart-values-mapping) |
| `networkPolicy.temporalPort` | `7233` | [Helm chart values](./configuration.md#helm-chart-values-mapping) |
| `networkPolicy.httpsExcept` | `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `169.254.0.0/16` | [Helm chart values](./configuration.md#helm-chart-values-mapping) |
| `admissionPolicy.enabled` | `false` | [Helm chart values](./configuration.md#helm-chart-values-mapping) |

Back to the [documentation index](./README.md).
