import { useEffect, useRef, useState } from "react";
import { Pencil, Search, X } from "lucide-react";

import { supabase } from "./lib/supabase";

export type RequesterOption = { id: string; displayName: string };

/** Antwort von `ticket-requesters` → «search» (tolerant). */
export function parseRequesterOptions(value: unknown): RequesterOption[] {
  const data =
    typeof value === "object" && value !== null && "data" in value
      ? (value as { data?: unknown }).data
      : null;
  const list =
    typeof data === "object" && data !== null && "requesters" in data
      ? (data as { requesters?: unknown }).requesters
      : null;
  if (!Array.isArray(list)) return [];
  return list.flatMap((entry): RequesterOption[] => {
    if (typeof entry !== "object" || entry === null) return [];
    const row = entry as { id?: unknown; displayName?: unknown };
    return typeof row.id === "string" && typeof row.displayName === "string"
      ? [{ id: row.id, displayName: row.displayName }]
      : [];
  });
}

/**
 * Anfragende Person eines Tickets wechseln: Stift neben dem Namen öffnet eine
 * Suche über die anfragenden Personen des Mandanten (wie beim Erfassen).
 */
export function TicketRequesterChange({
  tenantId,
  currentId,
  disabled,
  onSelect,
}: {
  tenantId: string;
  currentId: string | null;
  disabled?: boolean;
  onSelect: (requester: RequesterOption) => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<RequesterOption[]>([]);
  const [state, setState] = useState<"idle" | "loading" | "error">("idle");
  const [saving, setSaving] = useState(false);
  const requestRef = useRef(0);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (open) inputRef.current?.focus();
  }, [open]);

  useEffect(() => {
    if (!open || !supabase) return;
    const text = query.trim();
    if (Array.from(text).length < 2) {
      setResults([]);
      setState("idle");
      return;
    }
    const requestId = requestRef.current + 1;
    requestRef.current = requestId;
    setState("loading");
    const client = supabase;
    const timer = window.setTimeout(() => {
      void client.functions
        .invoke("ticket-requesters", {
          body: {
            type: "search",
            tenantId,
            query: Array.from(text).slice(0, 120).join(""),
          },
        })
        .then(({ data, error }) => {
          if (requestRef.current !== requestId) return;
          if (error) throw error;
          setResults(
            parseRequesterOptions(data).filter(
              (option) => option.id !== currentId,
            ),
          );
          setState("idle");
        })
        .catch(() => {
          if (requestRef.current === requestId) setState("error");
        });
    }, 250);
    return () => window.clearTimeout(timer);
  }, [currentId, open, query, tenantId]);

  const close = () => {
    setOpen(false);
    setQuery("");
    setResults([]);
    setState("idle");
  };

  if (!open) {
    return (
      <button
        aria-label="Anfragende Person wechseln"
        className="icon-button ticket-requester-change__open"
        disabled={disabled}
        onClick={() => setOpen(true)}
        title="Anfragende Person wechseln"
        type="button"
      >
        <Pencil aria-hidden="true" size={14} />
      </button>
    );
  }

  return (
    <div className="ticket-requester-change">
      <div className="ticket-requester-change__field">
        <Search aria-hidden="true" size={15} />
        <input
          aria-label="Anfragende Person suchen"
          disabled={saving}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Escape") close();
          }}
          placeholder="Name oder E-Mail suchen …"
          ref={inputRef}
          type="search"
          value={query}
        />
        <button
          aria-label="Abbrechen"
          className="icon-button"
          disabled={saving}
          onClick={close}
          type="button"
        >
          <X aria-hidden="true" size={14} />
        </button>
      </div>
      {state === "loading" ? (
        <p className="ticket-requester-change__hint">Wird gesucht …</p>
      ) : state === "error" ? (
        <p className="ticket-requester-change__hint" role="alert">
          Die Suche ist nicht gelungen.
        </p>
      ) : Array.from(query.trim()).length >= 2 && results.length === 0 ? (
        <p className="ticket-requester-change__hint">Keine Person gefunden.</p>
      ) : null}
      {results.length > 0 ? (
        <ul className="ticket-requester-change__results">
          {results.slice(0, 8).map((option) => (
            <li key={option.id}>
              <button
                disabled={saving}
                onClick={() => {
                  setSaving(true);
                  void onSelect(option)
                    .then(close)
                    .finally(() => setSaving(false));
                }}
                type="button"
              >
                {option.displayName}
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
