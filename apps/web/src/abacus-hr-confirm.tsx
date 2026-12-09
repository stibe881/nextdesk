import { Check, LoaderCircle } from "lucide-react";
import { useEffect, useState } from "react";

import {
  abacusHrErrorText,
  abacusHrTokenFromHash,
  parseAbacusHrResponse,
  type AbacusHrPreview,
} from "./lib/abacus-hr-confirm";
import { supabase } from "./lib/supabase";
import "./requester-ticket-progress.css";

async function errorCode(error: unknown): Promise<string | null> {
  const context =
    typeof error === "object" && error !== null && "context" in error
      ? (error as { context?: unknown }).context
      : null;
  if (!(context instanceof Response)) return null;
  try {
    const body = (await context.clone().json()) as {
      error?: { code?: unknown };
    };
    return typeof body.error?.code === "string" ? body.error.code : null;
  } catch {
    return null;
  }
}

async function callConfirm(
  body: Record<string, unknown>,
): Promise<AbacusHrPreview> {
  if (!supabase) throw new Error("not_configured");
  const { data, error } = await supabase.functions.invoke("abacus-hr-confirm", {
    body,
  });
  if (error) throw new Error((await errorCode(error)) ?? "failed");
  const parsed = parseAbacusHrResponse(data);
  if (!parsed) throw new Error("failed");
  return parsed;
}

/**
 * Public page for the button «Anpassung bestätigen» in the «HR melden» mail
 * (https://app.nextdesk.ch/#hr-bestaetigung=<token>). Opening the link
 * changes nothing; HR confirms with one click, then the card disappears in
 * nextDesk.
 */
export function AbacusHrConfirmPage() {
  const [token] = useState(() => abacusHrTokenFromHash(window.location.hash));
  const [preview, setPreview] = useState<AbacusHrPreview | null>(null);
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);

  useEffect(() => {
    window.history.replaceState(null, "", window.location.pathname);
    if (!token) {
      setError(abacusHrErrorText("token_invalid"));
      return;
    }
    void callConfirm({ token })
      .then(setPreview)
      .catch((cause: Error) => setError(abacusHrErrorText(cause.message)));
  }, [token]);

  async function confirm() {
    if (!token || pending) return;
    setPending(true);
    setError("");
    try {
      const result = await callConfirm({ token, confirm: true });
      setPreview((current) =>
        current ? { ...current, state: result.state } : result,
      );
    } catch (cause) {
      setError(abacusHrErrorText((cause as Error).message));
    } finally {
      setPending(false);
    }
  }

  const name = preview?.personName ?? "der mitarbeitenden Person";
  return (
    <main className="reminder-action-page">
      <section
        aria-labelledby="abacus-hr-heading"
        className="reminder-action-page__card"
      >
        <p className="eyebrow">NEXTDESK</p>
        <h1 id="abacus-hr-heading">
          {preview?.state === "done"
            ? "Danke, die Anpassung ist bestätigt"
            : `Anpassungen bei ${name}`}
        </h1>
        {!preview && !error ? (
          <p role="status">
            <LoaderCircle
              aria-hidden="true"
              className="ticket-detail-spinner"
              size={16}
            />{" "}
            Link wird geprüft …
          </p>
        ) : null}
        {preview?.state === "open" ? (
          <>
            {preview.message ? (
              <blockquote className="reminder-action-page__quote">
                {preview.message}
              </blockquote>
            ) : null}
            <p>
              Sind die Anpassungen erledigt? Mit dem Button wird die Meldung in
              nextDesk abgeschlossen.
            </p>
            <button
              className="primary-button"
              disabled={pending}
              onClick={() => void confirm()}
              type="button"
            >
              {pending ? (
                <LoaderCircle
                  aria-hidden="true"
                  className="ticket-detail-spinner"
                  size={16}
                />
              ) : (
                <Check aria-hidden="true" size={16} />
              )}{" "}
              Anpassung bestätigen
            </button>
          </>
        ) : null}
        {preview?.state === "closed" ? (
          <p>Diese Meldung ist in nextDesk bereits abgeschlossen.</p>
        ) : null}
        {preview?.state === "done" ? (
          <p role="status">
            Die Meldung ist in nextDesk abgeschlossen. Dieses Fenster kann
            geschlossen werden.
          </p>
        ) : null}
        {error ? (
          <p className="form-message form-message--error" role="alert">
            {error}
          </p>
        ) : null}
      </section>
    </main>
  );
}
