import Constants from "expo-constants";
import * as Crypto from "expo-crypto";
import { Platform } from "react-native";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";

import {
  clearSelectedTenantId,
  clearMobilePrivateState,
  getSelectedTenantId,
  prepareMobileUserContext,
  setSelectedTenantId,
} from "@/lib/mobile-private-state";
import {
  FORMALITY_PAIR_START,
  resolveFormalityPairs,
  tn,
} from "@/lib/formality";
import { mobileSecureStorage } from "@/lib/mobile-secure-storage";
import { base64UrlEncode, pkceS256Challenge, withTimeout } from "@/lib/pkce";
import {
  NextDeskRequestError,
  nextDeskErrorMessage,
} from "@/lib/nextdesk-error-messages";
import { isHttpResponse } from "@/lib/http-response";

type TenantContextInvalidationListener = (message: string) => void;
const tenantContextInvalidationListeners =
  new Set<TenantContextInvalidationListener>();
let tenantSelectionGeneration = 0;
let tenantSelectionQueue: Promise<void> = Promise.resolve();

class NoActiveMobileTenantError extends Error {}

/** Eine parallele Auswahl wurde atomar von einer neueren Auswahl überholt. */
export class MobileTenantSelectionChangedError extends Error {}

/**
 * Benachrichtigt den zentralen mobilen Arbeitsbereich, falls die gespeicherte
 * Mandantenauswahl nicht mehr aktiv ist. Datenlader dürfen nicht selbst auf
 * einen anderen Mandanten ausweichen.
 */
export function subscribeMobileTenantContextInvalidation(
  listener: TenantContextInvalidationListener,
): () => void {
  tenantContextInvalidationListeners.add(listener);
  return () => tenantContextInvalidationListeners.delete(listener);
}

function invalidateMobileTenantContext(message: string): void {
  tenantContextInvalidationListeners.forEach((listener) => listener(message));
}

async function withTenantSelectionLock<T>(
  operation: () => Promise<T>,
): Promise<T> {
  const previous = tenantSelectionQueue;
  let release: () => void = () => {};
  tenantSelectionQueue = new Promise<void>((resolve) => {
    release = resolve;
  });
  await previous;
  try {
    return await operation();
  } finally {
    release();
  }
}

function tenantSelectionChangedError(): MobileTenantSelectionChangedError {
  return new MobileTenantSelectionChangedError(
    "Die Arbeitsbereichsauswahl wurde inzwischen geändert.",
  );
}

async function invalidateUnavailableTenantSelection(input: {
  message: string;
  selectionGeneration: number;
  userId: string;
}): Promise<boolean> {
  return withTenantSelectionLock(async () => {
    if (input.selectionGeneration !== tenantSelectionGeneration) return false;
    await clearSelectedTenantId(input.userId);
    if (input.selectionGeneration !== tenantSelectionGeneration) return false;
    invalidateMobileTenantContext(input.message);
    return true;
  });
}

type NextDeskExtra = {
  nextDeskSupabaseUrl?: string;
  nextDeskSupabasePublishableKey?: string;
};

const extra = (Constants.expoConfig?.extra ?? {}) as NextDeskExtra;
// Expo Web can omit `Constants.expoConfig.extra` in a development iframe,
// although the same public values are available to Metro at bundle time.
// Native release builds retain the `extra` values from app.config.ts.
const url =
  extra.nextDeskSupabaseUrl?.trim() ??
  process.env.EXPO_PUBLIC_NEXTDESK_SUPABASE_URL?.trim() ??
  "";
const publishableKey =
  extra.nextDeskSupabasePublishableKey?.trim() ??
  process.env.EXPO_PUBLIC_NEXTDESK_SUPABASE_PUBLISHABLE_KEY?.trim() ??
  "";

export const isNextDeskConfigured = Boolean(url && publishableKey);

/** Öffentliche Verbindungsdaten (für die Apple-Watch-App, die dieselbe API nutzt). */
export const nextDeskPublicConfig = { url, publishableKey } as const;

const AUTH_TRANSACTION_KEY = "nextdesk:mobile:auth-transaction:v1";
const AUTH_TRANSACTION_TTL_MS = 10 * 60 * 1_000;
const AUTH_STORAGE_STEP_TIMEOUT_MS = 6_000;
const authStorageTimeoutMessage = () =>
  tn(
    "Der sichere Gerätespeicher hat nicht rechtzeitig geantwortet. Bitte entsperre das iPhone und versuche es erneut.",
    "Der sichere Gerätespeicher hat nicht rechtzeitig geantwortet. Bitte entsperren Sie das iPhone und versuchen Sie es erneut.",
  );
const SUPABASE_AUTH_STORAGE_KEY = (() => {
  try {
    return `sb-${new URL(url).hostname.split(".")[0]}-auth-token`;
  } catch {
    return "nextdesk-auth-token";
  }
})();

/**
 * Server texts can carry both forms of address as «⟦du␞sie⟧». Function
 * answers are resolved here, once, for the form the tenant uses.
 */
async function resolveFunctionResponse(response: Response): Promise<Response> {
  if (!response.url.includes("/functions/v1/")) return response;
  const type = response.headers.get("content-type") ?? "";
  if (!type.includes("json") && !type.includes("text")) return response;
  const text = await response.clone().text();
  if (!text.includes(FORMALITY_PAIR_START)) return response;
  return new Response(resolveFormalityPairs(text), {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

export const nextDesk: SupabaseClient | null = isNextDeskConfigured
  ? createClient(url, publishableKey, {
      global: {
        fetch: async (input, init) =>
          resolveFunctionResponse(await fetch(input, init)),
      },
      auth: {
        autoRefreshToken: true,
        detectSessionInUrl: false,
        flowType: "pkce",
        persistSession: true,
        storageKey: SUPABASE_AUTH_STORAGE_KEY,
        // Expo SecureStore maps to the encrypted iOS Keychain. Browser Preview
        // deliberately retains its localStorage fallback inside the adapter.
        storage: mobileSecureStorage,
      },
    })
  : null;

export function requireNextDesk(): SupabaseClient {
  if (!nextDesk) {
    throw new Error(
      tn(
        "Die mobile nextDesk-Verbindung ist noch nicht konfiguriert. Bitte aktualisiere die App.",
        "Die mobile nextDesk-Verbindung ist noch nicht konfiguriert. Bitte aktualisieren Sie die App.",
      ),
    );
  }
  return nextDesk;
}

let pendingAuthCompletion:
  { callbackKey: string; promise: Promise<void> } | undefined;
let lastCompletedCallbackKey: string | undefined;

export type NextDeskAuthFailureCode =
  | "provider_email_missing"
  | "provider_rejected"
  | "pkce_verifier_missing"
  | "callback_invalid"
  | "callback_unexpected"
  | "session_not_saved"
  | "exchange_failed";

class NextDeskAuthFailure extends Error {
  constructor(readonly code: NextDeskAuthFailureCode) {
    super(code);
    this.name = "NextDeskAuthFailure";
  }
}

function getNextDeskAuthFailureCode(error: unknown): NextDeskAuthFailureCode {
  if (error instanceof NextDeskAuthFailure) return error.code;

  const message = error instanceof Error ? error.message.toLowerCase() : "";
  if (
    message.includes("email") &&
    (message.includes("external provider") || message.includes("provider"))
  ) {
    return "provider_email_missing";
  }
  if (message.includes("code verifier") || message.includes("pkce")) {
    return "pkce_verifier_missing";
  }
  return "exchange_failed";
}

export function nextDeskAuthFailureCode(
  error: unknown,
): NextDeskAuthFailureCode {
  return getNextDeskAuthFailureCode(error);
}

export function nextDeskAuthFailureMessage(
  code: NextDeskAuthFailureCode | string | undefined,
): string {
  switch (code) {
    case "provider_email_missing":
      return "Microsoft Entra hat für dieses Konto keine E-Mail-Adresse an nextDesk übermittelt. Die Entra-Anmeldung benötigt den E-Mail-Anspruch.";
    case "pkce_verifier_missing":
      return tn(
        "Die sichere Anmelderückkehr ist abgelaufen. Bitte starte die SSO-Anmeldung erneut in dieser App.",
        "Die sichere Anmelderückkehr ist abgelaufen. Bitte starten Sie die SSO-Anmeldung erneut in dieser App.",
      );
    case "provider_rejected":
      return tn(
        "Die Microsoft-Anmeldung wurde nicht bestätigt. Bitte versuche es erneut.",
        "Die Microsoft-Anmeldung wurde nicht bestätigt. Bitte versuchen Sie es erneut.",
      );
    case "callback_invalid":
      return tn(
        "Die Anmelderückkehr ist ungültig oder abgelaufen. Bitte starte die SSO-Anmeldung erneut.",
        "Die Anmelderückkehr ist ungültig oder abgelaufen. Bitte starten Sie die SSO-Anmeldung erneut.",
      );
    case "callback_unexpected":
      return tn(
        "Diese Anmelderückkehr gehört nicht zur aktuellen nextDesk-Anmeldung. Bitte starte die SSO-Anmeldung erneut.",
        "Diese Anmelderückkehr gehört nicht zur aktuellen nextDesk-Anmeldung. Bitte starten Sie die SSO-Anmeldung erneut.",
      );
    case "session_not_saved":
      return tn(
        "Die Anmeldung konnte nicht sicher auf diesem Gerät gespeichert werden. Bitte versuche es erneut.",
        "Die Anmeldung konnte nicht sicher auf diesem Gerät gespeichert werden. Bitte versuchen Sie es erneut.",
      );
    default:
      return tn(
        "Die SSO-Anmeldung konnte nicht abgeschlossen werden. Bitte versuche es erneut.",
        "Die SSO-Anmeldung konnte nicht abgeschlossen werden. Bitte versuchen Sie es erneut.",
      );
  }
}

/**
 * This exact address is registered in Supabase Authentication and is handled
 * by the production iOS bundle.  Keep it aligned with `app.config.ts`.
 */
export const nextDeskAuthRedirectUrl = "ch.grossict.nextdesk://auth/callback";

/**
 * Native Sign-in must return to the registered app scheme. In the browser
 * preview, however, the callback must stay on the same HTTPS origin so its
 * PKCE verifier and localStorage session remain available to Supabase.
 */
export function getNextDeskAuthRedirectUrl(): string {
  if (Platform.OS === "web" && typeof window !== "undefined") {
    return new URL("/auth/callback", window.location.origin).toString();
  }
  return nextDeskAuthRedirectUrl;
}

type AuthTransaction = {
  expiresAt: number;
  kind: "magic" | "oauth";
};

function isTrustedWebCallback(url: URL): boolean {
  return (
    Platform.OS === "web" &&
    typeof window !== "undefined" &&
    url.origin === window.location.origin &&
    url.pathname.replace(/\/+$/, "") === "/auth/callback"
  );
}

export function isNextDeskAuthCallback(url: string): boolean {
  try {
    const parsed = new URL(url);
    const callbackPath = parsed.pathname.replace(/\/+$/, "");
    return (
      parsed.protocol === "ch.grossict.nextdesk:" &&
      // `scheme://auth/callback` is represented by the native URL parser as
      // host `auth` and path `/callback`. Web/Expo tooling can also emit the
      // equivalent path-only form `scheme:///auth/callback`; accept both.
      ((parsed.hostname === "auth" && callbackPath === "/callback") ||
        callbackPath === "/auth/callback")
    );
  } catch {
    return false;
  }
}

function parseAuthTransaction(value: string | null): AuthTransaction | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(value) as Partial<AuthTransaction>;
    if (
      (parsed.kind !== "oauth" && parsed.kind !== "magic") ||
      typeof parsed.expiresAt !== "number" ||
      !Number.isFinite(parsed.expiresAt) ||
      parsed.expiresAt <= Date.now()
    ) {
      return null;
    }
    return parsed as AuthTransaction;
  } catch {
    return null;
  }
}

async function readAuthTransaction(): Promise<AuthTransaction | null> {
  const stored = await mobileSecureStorage.getItem(AUTH_TRANSACTION_KEY);
  const transaction = parseAuthTransaction(stored);
  if (!transaction && stored) {
    await mobileSecureStorage.removeItem(AUTH_TRANSACTION_KEY);
  }
  return transaction;
}

export async function beginNextDeskOAuth(): Promise<void> {
  const transaction: AuthTransaction = {
    expiresAt: Date.now() + AUTH_TRANSACTION_TTL_MS,
    kind: "oauth",
  };
  await withTimeout(
    mobileSecureStorage.setItem(
      AUTH_TRANSACTION_KEY,
      JSON.stringify(transaction),
    ),
    AUTH_STORAGE_STEP_TIMEOUT_MS,
    authStorageTimeoutMessage(),
  );
}

function secureRandomBytes(length: number): Uint8Array {
  try {
    // Synchronous OS CSPRNG; no promise can stall the sign-in start.
    return Crypto.getRandomBytes(length);
  } catch {
    const bytes = new Uint8Array(length);
    const webCrypto = (
      globalThis as {
        crypto?: { getRandomValues?: (array: Uint8Array) => Uint8Array };
      }
    ).crypto;
    if (!webCrypto?.getRandomValues) {
      throw new Error(
        "Dieses Gerät stellt keinen sicheren Zufallsgenerator für die Anmeldung bereit.",
      );
    }
    webCrypto.getRandomValues(bytes);
    return bytes;
  }
}

/**
 * Native SSO start without asynchronous platform crypto: the verifier comes
 * from the synchronous OS CSPRNG, the S256 challenge is computed in pure
 * JavaScript and the verifier is stored only in the encrypted iOS Keychain in
 * exactly the JSON format Supabase reads during `exchangeCodeForSession`.
 */
export async function createNativeNextDeskOAuthUrl(
  redirectTo: string,
): Promise<string> {
  if (Platform.OS === "web") {
    throw new Error(
      "Der native SSO-Start ist nur in der mobilen App verfügbar.",
    );
  }
  if (!url)
    throw new Error("Die mobile nextDesk-Verbindung ist nicht konfiguriert.");

  const verifier = base64UrlEncode(secureRandomBytes(32));
  const codeChallenge = pkceS256Challenge(verifier);
  await withTimeout(
    mobileSecureStorage.setItem(
      `${SUPABASE_AUTH_STORAGE_KEY}-code-verifier`,
      JSON.stringify(verifier),
    ),
    AUTH_STORAGE_STEP_TIMEOUT_MS,
    authStorageTimeoutMessage(),
  );

  const authorizationUrl = new URL(
    "auth/v1/authorize",
    `${url.replace(/\/$/, "")}/`,
  );
  authorizationUrl.search = new URLSearchParams({
    provider: "azure",
    redirect_to: redirectTo,
    // Entra liefert mit dem Profil-Scope den Anzeigenamen in korrekter
    // Schreibweise; E-Mail bleibt für die Mandantenzuordnung erforderlich.
    scopes: "openid profile email",
    code_challenge: codeChallenge,
    code_challenge_method: "S256",
  }).toString();
  return authorizationUrl.toString();
}

/**
 * Binds an e-mail link (sign-in link or registration confirmation) to this
 * device. Registration confirmations may be opened much later, so the caller
 * can extend the validity.
 */
export async function beginNextDeskMagicLink(
  ttlMs: number = AUTH_TRANSACTION_TTL_MS,
): Promise<void> {
  const transaction: AuthTransaction = {
    expiresAt: Date.now() + ttlMs,
    kind: "magic",
  };
  await mobileSecureStorage.setItem(
    AUTH_TRANSACTION_KEY,
    JSON.stringify(transaction),
  );
}

export async function clearNextDeskAuthTransaction(): Promise<void> {
  await mobileSecureStorage.removeItem(AUTH_TRANSACTION_KEY);
}

/** Completes only a PKCE code callback bound to an app-initiated transaction. */
export async function completeNextDeskAuth(callbackUrl: string): Promise<void> {
  const callback = new URL(callbackUrl);
  if (!isNextDeskAuthCallback(callbackUrl) && !isTrustedWebCallback(callback)) {
    throw new NextDeskAuthFailure("callback_invalid");
  }
  const code = callback.searchParams.get("code");
  // A provider code is single-use. Dedupe by the callback credential rather
  // than the raw URL because Expo and WebBrowser can normalize one deep link
  // differently while returning it to the already running app.
  const callbackKey = code ? `pkce:${code}` : "invalid";

  if (lastCompletedCallbackKey === callbackKey) return;
  if (pendingAuthCompletion?.callbackKey === callbackKey) {
    return pendingAuthCompletion.promise;
  }

  const promise = (async () => {
    const providerError =
      callback.searchParams.get("error_description") ??
      callback.searchParams.get("error");
    if (providerError) {
      await clearNextDeskAuthTransaction();
      throw new NextDeskAuthFailure(
        getNextDeskAuthFailureCode(new Error(providerError)),
      );
    }

    if (!code) {
      throw new NextDeskAuthFailure("callback_invalid");
    }

    const transaction = await readAuthTransaction();
    if (!transaction) {
      throw new NextDeskAuthFailure("callback_unexpected");
    }

    const { error } = await requireNextDesk().auth.exchangeCodeForSession(code);
    if (error) {
      throw new NextDeskAuthFailure(getNextDeskAuthFailureCode(error));
    }

    const {
      data: { session },
    } = await requireNextDesk().auth.getSession();
    if (!session) throw new NextDeskAuthFailure("session_not_saved");
    await clearNextDeskAuthTransaction();
    lastCompletedCallbackKey = callbackKey;
  })();

  pendingAuthCompletion = { callbackKey, promise };
  try {
    await promise;
  } finally {
    if (pendingAuthCompletion?.promise === promise) {
      pendingAuthCompletion = undefined;
    }
  }
}

export type MobileTenant = {
  id: string;
  name: string;
  slug: string;
};

type TenantMembershipRow = {
  tenant_id: string;
  tenants: MobileTenant | MobileTenant[] | null;
};

function tenantFromMembership(row: TenantMembershipRow): MobileTenant | null {
  const tenant = Array.isArray(row.tenants) ? row.tenants[0] : row.tenants;
  if (
    !tenant ||
    typeof tenant.id !== "string" ||
    typeof tenant.name !== "string" ||
    typeof tenant.slug !== "string"
  ) {
    return null;
  }
  return tenant;
}

export async function getMobileUserId(): Promise<string> {
  const {
    data: { user },
    error,
  } = await requireNextDesk().auth.getUser();
  if (error || !user?.id) throw new Error("Die Anmeldung ist abgelaufen.");
  await prepareMobileUserContext(user.id);
  return user.id;
}

export async function listMobileTenants(): Promise<MobileTenant[]> {
  const client = requireNextDesk();
  const userId = await getMobileUserId();
  const { data, error } = await client
    .from("tenant_memberships")
    .select("tenant_id, tenants(id, name, slug)")
    .eq("status", "active");
  if (error) throw error;

  const tenants = ((data ?? []) as TenantMembershipRow[])
    .map(tenantFromMembership)
    .filter((tenant): tenant is MobileTenant => Boolean(tenant))
    .sort((left, right) => left.name.localeCompare(right.name, "de-CH"));
  if (tenants.length === 0) {
    throw new NoActiveMobileTenantError(
      "Für dieses Konto ist kein aktiver nextDesk-Mandant verfügbar.",
    );
  }
  // Persisting this context is intentionally scoped to the authenticated user.
  // No tenant information is inferred from ticket content or URL parameters.
  await prepareMobileUserContext(userId);
  return tenants;
}

export async function selectMobileTenant(
  tenantId: string,
): Promise<MobileTenant> {
  const selectionGeneration = tenantSelectionGeneration + 1;
  tenantSelectionGeneration = selectionGeneration;
  const userId = await getMobileUserId();
  let tenants: MobileTenant[];
  try {
    tenants = await listMobileTenants();
  } catch (error) {
    if (!(error instanceof NoActiveMobileTenantError)) throw error;
    const message =
      "Für dieses Konto ist kein aktiver Arbeitsbereich verfügbar.";
    const invalidated = await invalidateUnavailableTenantSelection({
      message,
      selectionGeneration,
      userId,
    });
    if (!invalidated) throw tenantSelectionChangedError();
    throw new Error(message);
  }
  const tenant = tenants.find((candidate) => candidate.id === tenantId);
  if (!tenant) {
    throw new Error(
      tn(
        "Dieser Mandant ist für dein Konto nicht aktiv.",
        "Dieser Mandant ist für Ihr Konto nicht aktiv.",
      ),
    );
  }
  return withTenantSelectionLock(async () => {
    if (selectionGeneration !== tenantSelectionGeneration)
      throw tenantSelectionChangedError();
    await setSelectedTenantId(userId, tenant.id);
    if (selectionGeneration !== tenantSelectionGeneration)
      throw tenantSelectionChangedError();
    return tenant;
  });
}

export async function loadCurrentTenant(options?: {
  allowInitialSelection?: boolean;
}): Promise<MobileTenant> {
  const selectionGeneration = tenantSelectionGeneration;
  const userId = await getMobileUserId();
  let tenants: MobileTenant[];
  try {
    tenants = await listMobileTenants();
  } catch (error) {
    if (!(error instanceof NoActiveMobileTenantError)) throw error;
    const message =
      "Für dieses Konto ist kein aktiver Arbeitsbereich verfügbar.";
    const invalidated = await invalidateUnavailableTenantSelection({
      message,
      selectionGeneration,
      userId,
    });
    if (!invalidated) throw tenantSelectionChangedError();
    throw new Error(message);
  }
  // Bei einer erstmaligen Anmeldung wird ein initialer, benutzergebundener
  // Arbeitsbereich festgelegt. Bestehende Auswahlen werden nie still ersetzt.
  return withTenantSelectionLock(async () => {
    if (selectionGeneration !== tenantSelectionGeneration)
      throw tenantSelectionChangedError();
    const selectedTenantId = await getSelectedTenantId(userId);
    if (selectionGeneration !== tenantSelectionGeneration)
      throw tenantSelectionChangedError();
    if (selectedTenantId) {
      const selectedTenant = tenants.find(
        (candidate) => candidate.id === selectedTenantId,
      );
      if (selectedTenant) return selectedTenant;

      const message =
        "Der bisherige Arbeitsbereich ist nicht mehr aktiv. Bitte den Arbeitsbereich erneut bestätigen.";
      await clearSelectedTenantId(userId);
      if (selectionGeneration !== tenantSelectionGeneration)
        throw tenantSelectionChangedError();
      invalidateMobileTenantContext(message);
      throw new Error(message);
    }
    if (options?.allowInitialSelection !== true) {
      throw new Error(
        "Der Arbeitsbereich muss zuerst zentral bestätigt werden.",
      );
    }
    const initialSelectionGeneration = tenantSelectionGeneration + 1;
    tenantSelectionGeneration = initialSelectionGeneration;
    const initialTenant = tenants[0];
    await setSelectedTenantId(userId, initialTenant.id);
    if (initialSelectionGeneration !== tenantSelectionGeneration)
      throw tenantSelectionChangedError();
    return initialTenant;
  });
}

export async function clearMobileWorkspace(): Promise<void> {
  await clearMobilePrivateState();
}

/** Uses the production SSO access gate instead of trusting client-side profile data. */
export async function resolveMobileSsoEnforcement(): Promise<boolean> {
  const { data, error } = await requireNextDesk().functions.invoke(
    "tenant-sso-access",
    { body: {} },
  );
  if (error) throw error;
  if (typeof data !== "object" || data === null || !("data" in data)) {
    throw new Error("Die SSO-Zugangsprüfung ist unvollständig.");
  }
  const payload = (data as { data?: unknown }).data;
  if (typeof payload !== "object" || payload === null) {
    throw new Error("Die SSO-Zugangsprüfung ist unvollständig.");
  }
  const value = payload as { scope?: unknown; ssoEnforced?: unknown };
  if (value.scope === "unmanaged") return false;
  if (value.scope === "tenant" && typeof value.ssoEnforced === "boolean") {
    return value.ssoEnforced;
  }
  throw new Error("Die SSO-Zugangsprüfung ist unvollständig.");
}

export async function invokeNextDesk<T>(
  functionName: string,
  body: Record<string, unknown>,
): Promise<T> {
  const client = requireNextDesk();
  const { data, error } = await client.functions.invoke(functionName, { body });
  if (error) {
    const context =
      typeof error === "object" && error !== null && "context" in error
        ? (error as { context?: unknown }).context
        : undefined;
    if (isHttpResponse(context)) {
      const payload: unknown = await context
        .clone()
        .json()
        .catch(() => null);
      const envelope =
        typeof payload === "object" &&
        payload !== null &&
        "error" in payload &&
        typeof (payload as { error?: unknown }).error === "object" &&
        (payload as { error?: unknown }).error !== null
          ? (payload as { error: { code?: unknown; message?: unknown } }).error
          : null;
      const code = typeof envelope?.code === "string" ? envelope.code : null;
      const serverMessage =
        typeof envelope?.message === "string" && envelope.message.trim()
          ? envelope.message.trim()
          : null;
      throw new NextDeskRequestError(
        serverMessage ?? nextDeskErrorMessage(code, context.status),
        code,
        context.status,
      );
    }
    throw new NextDeskRequestError(
      tn(
        "nextDesk ist nicht erreichbar. Bitte prüfe deine Internetverbindung.",
        "nextDesk ist nicht erreichbar. Bitte prüfen Sie Ihre Internetverbindung.",
      ),
      null,
    );
  }
  return data as T;
}
