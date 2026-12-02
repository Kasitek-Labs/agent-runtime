export interface RestateClientConfig {
  ingressUrl: string;
  adminUrl: string;
}

export class RestateClient {
  constructor(private readonly config: RestateClientConfig) {}

  async sendWorkflow(
    serviceName: string,
    key: string,
    handler: string,
    payload: unknown,
  ): Promise<{ invocationId?: string }> {
    const base = this.config.ingressUrl.replace(/\/+$/, "");
    const url = `${base}/${encodeURIComponent(serviceName)}/${encodeURIComponent(key)}/${encodeURIComponent(handler)}/send`;
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (res.status === 409) {
      // Workflow key already accepted by Restate on an earlier attempt
      return {};
    }
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`Restate send failed (${res.status}): ${text}`);
    }
    try {
      const body = (await res.json()) as { invocationId?: string };
      return body;
    } catch {
      return {};
    }
  }

  async resolveAwakeable(awakeableId: string, payload: unknown): Promise<void> {
    const base = this.config.ingressUrl.replace(/\/+$/, "");
    const url = `${base}/restate/awakeables/${encodeURIComponent(awakeableId)}/resolve`;
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`Restate awakeable resolve failed (${res.status}): ${text}`);
    }
  }

  async rejectAwakeable(awakeableId: string, reason: string): Promise<void> {
    const base = this.config.ingressUrl.replace(/\/+$/, "");
    const url = `${base}/restate/awakeables/${encodeURIComponent(awakeableId)}/reject`;
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: reason,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`Restate awakeable reject failed (${res.status}): ${text}`);
    }
  }

  async registerDeployment(serviceUrl: string): Promise<void> {
    const base = this.config.adminUrl.replace(/\/+$/, "");
    const res = await fetch(`${base}/deployments`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ uri: serviceUrl, force: true }),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`Restate deployment registration failed (${res.status}): ${text}`);
    }
  }
}
