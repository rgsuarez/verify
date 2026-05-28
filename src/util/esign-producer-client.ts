// IAM sigv4-signed HTTP client for an e-signature Producer API.
//
// Verify is a QA tool, not a production e-sign client, so the surface stays
// narrow: just the four endpoints the signing-ceremony-happy-path check needs
// (createCeremony, getCeremony, cancelCeremony, plus a small request helper).
//
// Credentials: defaultProvider() walks env vars (AWS_ACCESS_KEY_ID/...) then
// ~/.aws/credentials then an attached IAM role (Lambda/ECS/IMDS). Same chain
// every AWS SDK uses.

import { Sha256 } from "@aws-crypto/sha256-js";
import { defaultProvider } from "@aws-sdk/credential-provider-node";
import { HttpRequest } from "@smithy/protocol-http";
import { SignatureV4 } from "@smithy/signature-v4";
import type { AwsCredentialIdentity, AwsCredentialIdentityProvider } from "@smithy/types";

export type FieldKind = "SIGNATURE" | "INITIALS" | "TEXT" | "DATE" | "ADDRESS" | "CHECKBOX" | "DROPDOWN";

export type CeremonyStatus = "PENDING" | "IN_PROGRESS" | "COMPLETED" | "DECLINED" | "EXPIRED" | "CANCELLED";

export type SignerStatus = "PENDING" | "INVITED" | "VIEWED" | "SIGNED" | "DECLINED" | "EXPIRED";

export interface SignerRoleDef {
  id: string;
  label: string;
  order: number;
  required?: boolean;
}

export interface FieldDef {
  id: string;
  kind: FieldKind;
  role: string;
  required: boolean;
  page: number;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface SignerDef {
  role: string;
  legalName: string;
  email: string;
}

export interface CreateCeremonyInput {
  purpose: string;
  document: { s3Uri: string };
  signerRoles: SignerRoleDef[];
  fields: FieldDef[];
  signers: SignerDef[];
  expiresInHours?: number;
  metadata?: Record<string, unknown>;
}

export interface CeremonySigner {
  signerId: string;
  role: string;
  legalName: string;
  email: string;
  status: SignerStatus;
  signUrl: string;
}

export interface CreatedCeremony {
  ceremonyId: string;
  status: CeremonyStatus;
  purpose: string;
  createdAt: string;
  expiresAt: string;
  signers: CeremonySigner[];
}

export interface EsignProducerClientOptions {
  /** API base URL, e.g. `https://api.eleet.ai`. */
  baseUrl: string;
  /** AWS region. Defaults to AWS_REGION env, then us-east-1. */
  region?: string;
  /** Credentials override. Defaults to the standard Node provider chain. */
  credentials?: AwsCredentialIdentity | AwsCredentialIdentityProvider;
  /** Per-call timeout (ms). Default 30s. */
  timeoutMs?: number;
  /** Test injection: override fetch. Defaults to global fetch. */
  fetch?: typeof fetch;
}

/**
 * Thrown when the Producer API returns a non-2xx. Carries the parsed body
 * (when JSON) so callers can read structured error fields without re-parsing.
 */
export class EsignApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly body: unknown,
    message: string,
  ) {
    super(message);
    this.name = "EsignApiError";
  }
}

interface RequestInit {
  method: "GET" | "POST" | "PUT" | "DELETE";
  path: string;
  body?: unknown;
}

export class EsignProducerClient {
  private readonly baseUrl: string;
  private readonly region: string;
  private readonly signer: SignatureV4;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(opts: EsignProducerClientOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, "");
    this.region = opts.region ?? process.env["AWS_REGION"] ?? "us-east-1";
    this.fetchImpl = opts.fetch ?? globalThis.fetch.bind(globalThis);
    this.timeoutMs = opts.timeoutMs ?? 30_000;
    this.signer = new SignatureV4({
      service: "execute-api",
      region: this.region,
      credentials: opts.credentials ?? defaultProvider(),
      sha256: Sha256,
    });
  }

  /** Allocate a stub ceremony for the verify probe. */
  createCeremony(input: CreateCeremonyInput): Promise<CreatedCeremony> {
    return this.request<CreatedCeremony>({
      method: "POST",
      path: "/v1/ceremonies",
      body: input,
    });
  }

  /** Cancel — must run in finally{} regardless of test outcome to avoid table leaks. */
  cancelCeremony(ceremonyId: string): Promise<{ ceremonyId: string; status: string }> {
    return this.request({
      method: "POST",
      path: `/v1/ceremonies/${encodeURIComponent(ceremonyId)}/cancel`,
    });
  }

  private async request<T>(init: RequestInit): Promise<T> {
    const url = new URL(this.baseUrl + init.path);
    const bodyString = init.body === undefined ? undefined : JSON.stringify(init.body);

    const headers: Record<string, string> = {
      host: url.host,
      accept: "application/json",
    };
    if (bodyString !== undefined) headers["content-type"] = "application/json";

    const sigv4Request = new HttpRequest({
      method: init.method,
      protocol: url.protocol,
      hostname: url.hostname,
      ...(url.port ? { port: Number(url.port) } : {}),
      path: url.pathname + url.search,
      headers,
      ...(bodyString !== undefined ? { body: bodyString } : {}),
    });
    const signed = await this.signer.sign(sigv4Request);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    let resp: Response;
    try {
      const fetchInit: globalThis.RequestInit = {
        method: signed.method,
        headers: flattenHeaders(signed.headers),
        signal: controller.signal,
      };
      if (signed.body !== undefined) fetchInit.body = signed.body as BodyInit;
      resp = await this.fetchImpl(url.toString(), fetchInit);
    } catch (err) {
      throw new EsignApiError(0, undefined, `network error: ${(err as Error).message ?? String(err)}`);
    } finally {
      clearTimeout(timer);
    }

    if (resp.ok) {
      if (resp.status === 204) return undefined as unknown as T;
      const text = await resp.text();
      if (text === "") return undefined as unknown as T;
      return JSON.parse(text) as T;
    }

    let parsed: unknown;
    try {
      parsed = await resp.json();
    } catch {
      parsed = undefined;
    }
    throw new EsignApiError(resp.status, parsed, `HTTP ${resp.status}`);
  }
}

function flattenHeaders(bag: Record<string, string | string[] | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(bag)) {
    if (v === undefined) continue;
    out[k] = Array.isArray(v) ? v.join(", ") : v;
  }
  return out;
}
