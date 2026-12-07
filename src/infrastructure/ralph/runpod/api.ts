/**
 * The few RunPod GraphQL calls the executor needs: list, create, resume, stop
 */

import type { RunpodConfig } from "./config.ts";

const ENDPOINT = "https://api.runpod.io/graphql";

export interface PodInfo {
  id: string;
  name: string;
  /** RUNNING, EXITED, ... as RunPod reports it */
  status: string;
  costPerHr: number;
  gpu: string | null;
  /** The public SSH endpoint, once the pod's container is up */
  ssh: { host: string; port: number } | null;
}

export interface RunpodApi {
  /** Pods whose name starts with `prefix` */
  listPods(prefix: string): Promise<PodInfo[]>;
  /** Deploy a pod from the first GPU offer that is free; null when none is */
  createPod(
    config: RunpodConfig,
    name: string,
    publicKey: string,
  ): Promise<PodInfo | null>;
  /** Start a stopped pod again; false when its machine has no free GPU */
  resumePod(id: string): Promise<boolean>;
  stopPod(id: string): Promise<void>;
  terminatePod(id: string): Promise<void>;
}

type Fetch = (url: string, init: RequestInit) => Promise<Response>;

const POD_FIELDS =
  "id name desiredStatus costPerHr machine { gpuDisplayName } runtime { ports { ip publicPort privatePort isIpPublic } }";

interface RawPod {
  id: string;
  name: string;
  desiredStatus: string;
  costPerHr?: number;
  machine?: { gpuDisplayName?: string } | null;
  runtime?: {
    ports?: {
      ip: string;
      publicPort: number;
      privatePort: number;
      isIpPublic: boolean;
    }[];
  } | null;
}

export function toPodInfo(raw: RawPod): PodInfo {
  const port = raw.runtime?.ports?.find(
    (p) => p.privatePort === 22 && p.isIpPublic,
  );
  return {
    id: raw.id,
    name: raw.name,
    status: raw.desiredStatus,
    costPerHr: raw.costPerHr ?? 0,
    gpu: raw.machine?.gpuDisplayName ?? null,
    ssh: port ? { host: port.ip, port: port.publicPort } : null,
  };
}

/** Offers in the order to try them: each GPU type, community cloud before secure for ALL */
export function offers(config: RunpodConfig): { cloud: string; gpu: string }[] {
  const clouds =
    config.cloud === "ALL" ? ["COMMUNITY", "SECURE"] : [config.cloud];
  return config.gpu_types.flatMap((gpu) =>
    clouds.map((cloud) => ({ cloud, gpu })),
  );
}

export function runpodApi(apiKey: string, fetchFn: Fetch = fetch): RunpodApi {
  const gql = async (
    query: string,
    variables?: Record<string, unknown>,
  ): Promise<{ data?: Record<string, unknown>; error?: string }> => {
    const res = await fetchFn(ENDPOINT, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({ query, ...(variables ? { variables } : {}) }),
    });
    const body = (await res.json().catch(() => null)) as {
      data?: Record<string, unknown>;
      errors?: { message?: string }[];
    } | null;
    const error = body?.errors?.map((e) => e.message).join("; ");
    if (!res.ok || !body) {
      return { error: error || `RunPod API returned HTTP ${res.status}` };
    }
    return { data: body.data ?? {}, ...(error ? { error } : {}) };
  };
  const must = async (query: string) => {
    const r = await gql(query);
    if (r.error) throw new Error(`RunPod API: ${r.error}`);
    return r.data ?? {};
  };

  return {
    async listPods(prefix) {
      const data = await must(`{ myself { pods { ${POD_FIELDS} } } }`);
      const pods = ((data.myself as { pods?: RawPod[] } | null)?.pods ??
        []) as RawPod[];
      return pods.filter((p) => p.name.startsWith(prefix)).map(toPodInfo);
    },
    async createPod(config, name, publicKey) {
      const query = `mutation($input: PodFindAndDeployOnDemandInput) { podFindAndDeployOnDemand(input: $input) { ${POD_FIELDS} } }`;
      for (const offer of offers(config)) {
        const input = {
          cloudType: offer.cloud,
          gpuCount: 1,
          gpuTypeId: offer.gpu,
          name,
          imageName: config.image,
          containerDiskInGb: config.container_disk_gb,
          volumeInGb: config.volume_gb,
          volumeMountPath: "/workspace",
          ports: "22/tcp",
          minVcpuCount: config.min_vcpus,
          minMemoryInGb: config.min_memory_gb,
          supportPublicIp: true,
          env: [{ key: "PUBLIC_KEY", value: publicKey }],
        };
        const r = await gql(query, { input });
        const pod = r.data?.podFindAndDeployOnDemand as RawPod | undefined;
        if (pod?.id) return toPodInfo(pod);
      }
      return null;
    },
    async resumePod(id) {
      const r = await gql(
        `mutation { podResume(input: {podId: ${JSON.stringify(id)}, gpuCount: 1}) { id desiredStatus } }`,
      );
      return !r.error && Boolean(r.data?.podResume);
    },
    async stopPod(id) {
      await must(
        `mutation { podStop(input: {podId: ${JSON.stringify(id)}}) { id desiredStatus } }`,
      );
    },
    async terminatePod(id) {
      await must(
        `mutation { podTerminate(input: {podId: ${JSON.stringify(id)}}) }`,
      );
    },
  };
}
