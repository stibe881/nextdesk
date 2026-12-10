import { tn } from "./lib/formality";
import { ProjectLinkCard } from "./project-link-card";
import { FormChips } from "./form-kit";
import {
  ChevronLeft,
  ChevronRight,
  ImagePlus,
  LayoutGrid,
  List,
  Minus,
  PackageCheck,
  Pencil,
  Plus,
  Search,
  ShoppingCart,
  Trash2,
  UserCog,
  X,
} from "lucide-react";
import { ShopCadreDialog } from "./shop-cadre";
import { MyTeams, TeamsTile, TeamWizard } from "./shop-teams";
import {
  teamsApi,
  type TeamRequestSummary,
  type TeamsContext,
} from "./lib/teams";
import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  type CSSProperties,
  type FormEvent,
} from "react";

import {
  EVENT_LABEL,
  ORDER_STATUS_LABEL,
  STOCK_LABEL,
  cadreVisibilityLabel,
  formatDate,
  newRequestId,
  procurementLabel,
  shopApi,
  SPEC_FIELDS,
  visibleForCadre,
  type CatalogItem,
  type InventoryOption,
  type OrderAction,
  type OrderDetail,
  type OrderSummary,
  type ShopContext,
  type ShopCategory,
  type ShopDepartment,
  type ShopPerson,
} from "./lib/shop";

import { confirmDialog, promptDialog } from "./app-dialog";
type Tab = "catalog" | "mine" | "teams" | "approvals" | "orders";
type CatalogLayout = "grid" | "list";
const LAYOUT_STORAGE_KEY = "nextdesk.shop.catalogLayout";

function readLayout(): CatalogLayout {
  try {
    return window.localStorage.getItem(LAYOUT_STORAGE_KEY) === "list"
      ? "list"
      : "grid";
  } catch {
    return "grid";
  }
}

function itemImage(item: CatalogItem): string | null {
  return item.imageUrls?.[0] ?? item.imageUrl ?? null;
}
type CartLine = {
  item: CatalogItem;
  quantity: number;
  /** Nur Ausleihartikel: Zeitraum pro Artikel (Pflicht). */
  loanFrom?: string | undefined;
  loanUntil?: string | undefined;
};

/** Letzter erlaubter Rückgabetag (Beginn + Höchstdauer − 1), sonst nichts. */
function addDaysIso(
  from: string | undefined,
  maxDays: number | null,
): string | undefined {
  if (!from || !maxDays) return undefined;
  const date = new Date(`${from}T00:00:00Z`);
  if (Number.isNaN(date.valueOf())) return undefined;
  date.setUTCDate(date.getUTCDate() + maxDays - 1);
  return date.toISOString().slice(0, 10);
}

function todayIso(): string {
  return new Date().toISOString().slice(0, 10);
}

export function Shop({
  focusOrderId,
  onFocusConsumed,
  tenantId,
}: {
  /** Opens this order (e.g. from a notification). */
  focusOrderId?: string | null | undefined;
  onFocusConsumed?: (() => void) | undefined;
  tenantId: string;
}) {
  const [context, setContext] = useState<ShopContext | null>(null);
  const [tab, setTab] = useState<Tab>("catalog");
  const [error, setError] = useState("");
  const [cart, setCart] = useState<CartLine[]>([]);
  const [openOrderId, setOpenOrderId] = useState<string | null>(
    focusOrderId ?? null,
  );

  useEffect(() => {
    if (!focusOrderId) return;
    setOpenOrderId(focusOrderId);
    onFocusConsumed?.();
  }, [focusOrderId, onFocusConsumed]);
  const [revision, setRevision] = useState(0);
  const [teamsContext, setTeamsContext] = useState<TeamsContext | null>(null);
  const [teamRequests, setTeamRequests] = useState<TeamRequestSummary[]>([]);
  const [teamWizardOpen, setTeamWizardOpen] = useState(false);

  const reloadTeams = useCallback(() => {
    teamsApi
      .context(tenantId)
      .then((next) => {
        setTeamsContext(next);
        return teamsApi.list(tenantId);
      })
      .then(setTeamRequests)
      .catch(() => {
        setTeamsContext(null);
        setTeamRequests([]);
      });
  }, [tenantId]);

  useEffect(() => {
    reloadTeams();
  }, [reloadTeams]);

  const reloadContext = useCallback(() => {
    shopApi
      .context(tenantId)
      .then((next) => {
        setContext(next);
        setError("");
      })
      .catch((nextError: Error) => setError(nextError.message));
  }, [tenantId]);

  useEffect(() => {
    setCart([]);
    setTab("catalog");
    reloadContext();
  }, [reloadContext]);

  const refresh = () => {
    setRevision((value) => value + 1);
    reloadContext();
  };

  if (error && !context) {
    return (
      <section className="shop">
        <p className="empty-state">{error}</p>
      </section>
    );
  }
  if (!context) {
    return (
      <section className="shop">
        <p className="empty-state">Shop wird geladen …</p>
      </section>
    );
  }

  const expiringTeams = teamRequests.filter(
    (request) =>
      request.status === "ready" &&
      request.daysLeft !== null &&
      request.daysLeft <= 14,
  ).length;
  const tabs: [Tab, string, number?][] = [
    ["catalog", "Katalog"],
    ["mine", "Meine Bestellungen"],
    ...(teamsContext && (teamsContext.available || teamRequests.length > 0)
      ? ([["teams", "Meine Teams", expiringTeams]] as [Tab, string, number][])
      : []),
    ...(context.pendingApprovals > 0 || context.canFulfill
      ? ([["approvals", "Freigaben", context.pendingApprovals]] as [
          Tab,
          string,
          number,
        ][])
      : []),
    ...(context.canFulfill
      ? ([["orders", "Bestellungen bearbeiten", context.openOrders]] as [
          Tab,
          string,
          number,
        ][])
      : []),
  ];

  return (
    <section className="shop" aria-label="Shop">
      <p className="shop-intro">
        Zubehör bestellen oder Geräte ausleihen. Der Support stellt die
        Bestellung bereit und bucht sie aus dem Lager.
        {context.managerName
          ? ` Freigaben gehen an ${context.managerName}.`
          : ""}
      </p>
      <nav className="shop__tabs" aria-label="Shop-Bereiche">
        {tabs.map(([key, label, count]) => (
          <button
            aria-current={tab === key ? "page" : undefined}
            className={
              tab === key ? "shop__tab shop__tab--active" : "shop__tab"
            }
            key={key}
            onClick={() => setTab(key)}
            type="button"
          >
            {label}
            {count ? <span className="shop__count">{count}</span> : null}
          </button>
        ))}
      </nav>

      {tab === "catalog" && teamsContext ? (
        <>
          {expiringTeams > 0 ? (
            <p className="shop-teams-warning" role="status">
              {expiringTeams === 1
                ? "Ein Team läuft in den nächsten 14 Tagen ab. "
                : `${expiringTeams} Teams laufen in den nächsten 14 Tagen ab. `}
              <button
                className="text-button"
                onClick={() => setTab("teams")}
                type="button"
              >
                Laufzeit verlängern
              </button>
            </p>
          ) : null}
          {teamsContext.available || teamRequests.length > 0 ? (
            <TeamsTile
              context={teamsContext}
              onOpen={() => setTeamWizardOpen(true)}
            />
          ) : null}
        </>
      ) : null}

      {tab === "teams" ? (
        <MyTeams
          onChanged={reloadTeams}
          requests={teamRequests}
          tenantId={tenantId}
        />
      ) : tab === "catalog" ? (
        <CatalogView
          cart={cart}
          canOrder={context.canOrder}
          canOrderForOthers={context.canFulfill}
          canManage={context.canManage}
          departments={context.departments ?? []}
          onCartChange={setCart}
          onOrdered={(orderId, forOther) => {
            setCart([]);
            refresh();
            setTab(forOther ? "orders" : "mine");
            setOpenOrderId(orderId);
          }}
          tenantId={tenantId}
        />
      ) : (
        <OrderList
          key={`${tab}:${revision}`}
          onOpen={setOpenOrderId}
          scope={
            tab === "mine" ? "mine" : tab === "approvals" ? "approvals" : "all"
          }
          tenantId={tenantId}
        />
      )}

      {teamWizardOpen && teamsContext ? (
        <TeamWizard
          context={teamsContext}
          onClose={() => setTeamWizardOpen(false)}
          onOrdered={() => {
            setTeamWizardOpen(false);
            setTab("teams");
            reloadTeams();
          }}
          tenantId={tenantId}
        />
      ) : null}

      {openOrderId ? (
        <OrderDialog
          onChanged={refresh}
          onClose={() => setOpenOrderId(null)}
          orderId={openOrderId}
          tenantId={tenantId}
        />
      ) : null}
    </section>
  );
}

/** Namen aller Kategorien eines Artikels. */
function itemCategories(item: CatalogItem): string[] {
  return item.categoryNames && item.categoryNames.length > 0
    ? item.categoryNames
    : [item.category];
}

/** Lager-, Ausleih- und Freigabe-Hinweise eines Artikels. */
function ShopBadges({ item }: { item: CatalogItem }) {
  return (
    <div className="shop__badges">
      <span className={`shop__stock shop__stock--${item.stockLevel}`}>
        {STOCK_LABEL[item.stockLevel]}
        {item.availableQuantity !== null ? ` (${item.availableQuantity})` : ""}
      </span>
      {item.kind === "loan" ? (
        <span className="shop__badge">
          Ausleihe
          {item.maxLoanDays ? ` · max. ${item.maxLoanDays} Tage` : ""}
        </span>
      ) : null}
      {item.requiresApproval ? (
        <span className="shop__badge shop__badge--approval">Mit Freigabe</span>
      ) : null}
      {item.visibleCadreLevels && item.visibleCadreLevels.length > 0 ? (
        <span className="shop__badge shop__badge--cadre">
          Nur {cadreVisibilityLabel(item.visibleCadreLevels)}
        </span>
      ) : null}
    </div>
  );
}

/** «Dazu bestellen»: Optionen eines Artikels, die mit eingelegt werden. */
function ShopOptionsPicker({
  canOrder,
  chosen,
  item,
  itemsById,
  onChange,
}: {
  canOrder: boolean;
  chosen: string[];
  item: CatalogItem;
  itemsById: Map<string, CatalogItem>;
  onChange: (ids: string[]) => void;
}) {
  if (!(item.optionItemIds ?? []).some((id) => itemsById.has(id))) return null;
  return (
    <fieldset className="shop__options">
      <legend>Dazu bestellen</legend>
      {(item.optionItemIds ?? []).map((id) => {
        const option = itemsById.get(id);
        if (!option) return null;
        const selected = chosen.includes(id);
        return (
          <label key={id}>
            <input
              checked={selected}
              disabled={!canOrder}
              onChange={() =>
                onChange(
                  selected
                    ? chosen.filter((entry) => entry !== id)
                    : [...chosen, id],
                )
              }
              type="checkbox"
            />
            <span>
              {option.name}
              {option.stockLevel === "out_of_stock" ? (
                <small> · {STOCK_LABEL.out_of_stock}</small>
              ) : null}
            </span>
          </label>
        );
      })}
    </fieldset>
  );
}

/** Artikelseite wie in einem Online-Shop: Fotos, alle Angaben, Bestellen. */
function ShopItemDialog({
  canOrder,
  chosen,
  item,
  itemsById,
  onAdd,
  onChangeOptions,
  onClose,
  onEdit,
}: {
  canOrder: boolean;
  chosen: string[];
  item: CatalogItem;
  itemsById: Map<string, CatalogItem>;
  onAdd: () => void;
  onChangeOptions: (ids: string[]) => void;
  onClose: () => void;
  onEdit?: (() => void) | undefined;
}) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  const specs = SPEC_FIELDS.filter(({ key }) => item.specifications?.[key]);
  return (
    <div
      className="contracts__dialog-backdrop"
      onClick={onClose}
      role="presentation"
    >
      <div
        aria-labelledby="shop-item-title"
        aria-modal="true"
        className="contracts__editor-dialog shop__item-dialog"
        onClick={(event) => event.stopPropagation()}
        role="dialog"
      >
        <header className="panel-heading">
          <div>
            <p className="eyebrow">{itemCategories(item).join(" · ")}</p>
            <h2 id="shop-item-title">{item.name}</h2>
            {item.articleNumber ? (
              <small className="shop__article-number">
                Art.-Nr. {item.articleNumber}
              </small>
            ) : null}
          </div>
          <div className="shop__dialog-head-actions">
            {onEdit ? (
              <button
                className="secondary-button"
                onClick={onEdit}
                type="button"
              >
                <Pencil aria-hidden="true" size={15} /> Bearbeiten
              </button>
            ) : null}
            <button
              aria-label="Schliessen"
              className="icon-button"
              onClick={onClose}
              type="button"
            >
              <X size={18} />
            </button>
          </div>
        </header>
        <div className="shop__item-layout">
          <ShopImageGallery item={item} />
          <div className="shop__item-info">
            <ShopBadges item={item} />
            {item.description ? (
              <p className="shop__item-description">{item.description}</p>
            ) : null}
            <ShopOptionsPicker
              canOrder={canOrder}
              chosen={chosen}
              item={item}
              itemsById={itemsById}
              onChange={onChangeOptions}
            />
            <button
              className="primary-button"
              disabled={!canOrder || !item.active}
              onClick={onAdd}
              type="button"
            >
              {item.kind === "loan" ? "Ausleihen" : "In den Warenkorb"}
              {chosen.length > 0 ? ` (+${chosen.length})` : ""}
            </button>
            {!item.active ? (
              <p className="shop__muted">
                Ausgeblendet – nur Verwaltende sehen diesen Artikel.
              </p>
            ) : null}
          </div>
        </div>
        {specs.length > 0 ? (
          <section aria-label="Technische Angaben" className="shop__item-specs">
            <h3>Technische Angaben</h3>
            <dl>
              {specs.map(({ key, label }) => (
                <div key={key}>
                  <dt>{label}</dt>
                  <dd>{item.specifications?.[key]}</dd>
                </div>
              ))}
            </dl>
          </section>
        ) : null}
      </div>
    </div>
  );
}

/** Cover photo with browsing when an article has several photos. */
function ShopImageGallery({ item }: { item: CatalogItem }) {
  const urls =
    item.imageUrls && item.imageUrls.length > 0
      ? item.imageUrls
      : item.imageUrl
        ? [item.imageUrl]
        : [];
  const [index, setIndex] = useState(0);
  const [coverFit, setCoverFit] = useState(false);
  const current = Math.min(index, Math.max(0, urls.length - 1));
  if (urls.length === 0) {
    return (
      <div className="shop__image" aria-hidden="true">
        <PackageCheck size={34} strokeWidth={1.5} />
      </div>
    );
  }
  return (
    <div
      className="shop__image shop__image--gallery"
      style={{ "--shop-image": `url("${urls[current]}")` } as CSSProperties}
    >
      <img
        alt={`${item.name}, Foto ${current + 1}`}
        className={coverFit ? "shop__image-fill" : undefined}
        onLoad={(event) => {
          // Fast quadratische oder 4:3-Fotos füllen das Feld ganz aus (ein
          // kleiner Rand wird beschnitten); breite oder hohe Fotos bleiben
          // vollständig sichtbar, der Rest wird weichgezeichnet gefüllt.
          const { naturalWidth, naturalHeight } = event.currentTarget;
          if (naturalWidth > 0 && naturalHeight > 0) {
            const ratio = naturalWidth / naturalHeight / (4 / 3);
            setCoverFit(ratio >= 0.85 && ratio <= 1.2);
          }
        }}
        src={urls[current]}
      />
      {urls.length > 1 ? (
        <>
          <button
            aria-label="Vorheriges Foto"
            className="shop__gallery-nav shop__gallery-nav--prev"
            onClick={() => setIndex((current - 1 + urls.length) % urls.length)}
            type="button"
          >
            <ChevronLeft size={16} />
          </button>
          <button
            aria-label="Nächstes Foto"
            className="shop__gallery-nav shop__gallery-nav--next"
            onClick={() => setIndex((current + 1) % urls.length)}
            type="button"
          >
            <ChevronRight size={16} />
          </button>
          <div className="shop__gallery-dots">
            {urls.map((url, dotIndex) => (
              <button
                aria-label={`Foto ${dotIndex + 1} anzeigen`}
                aria-pressed={dotIndex === current}
                className={
                  dotIndex === current
                    ? "shop__gallery-dot shop__gallery-dot--active"
                    : "shop__gallery-dot"
                }
                key={url}
                onClick={() => setIndex(dotIndex)}
                type="button"
              />
            ))}
          </div>
        </>
      ) : null}
    </div>
  );
}

function CatalogView({
  tenantId,
  cart,
  canOrder,
  canOrderForOthers,
  canManage,
  departments,
  onCartChange,
  onOrdered,
}: {
  tenantId: string;
  cart: CartLine[];
  canOrder: boolean;
  canOrderForOthers: boolean;
  canManage: boolean;
  departments: ShopDepartment[];
  onCartChange: (cart: CartLine[]) => void;
  onOrdered: (orderId: string, forOther: boolean) => void;
}) {
  const [items, setItems] = useState<CatalogItem[] | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState("all");
  const [loanOnly, setLoanOnly] = useState(false);
  const [showHidden, setShowHidden] = useState(true);
  const [layout, setLayoutState] = useState<CatalogLayout>(readLayout);
  const [revision, setRevision] = useState(0);
  const [editorRequest, setEditorRequest] = useState<EditorRequest | null>(
    null,
  );
  const [cadreOpen, setCadreOpen] = useState(false);

  const setLayout = (next: CatalogLayout) => {
    setLayoutState(next);
    try {
      window.localStorage.setItem(LAYOUT_STORAGE_KEY, next);
    } catch {
      // Ohne Speicher gilt die Wahl nur für diese Sitzung.
    }
  };
  const openEditor = (
    next:
      | { kind: "new" }
      | { kind: "edit"; item: CatalogItem }
      | { kind: "categories" },
  ) => {
    setNotice("");
    setEditorRequest({ ...next, nonce: Date.now() });
  };
  const removeItem = async (item: CatalogItem) => {
    if (
      !(await confirmDialog(
        `Artikel «${item.name}» löschen? Bestehende Bestellungen behalten den Artikelnamen.`,
      ))
    ) {
      return;
    }
    setError("");
    setNotice("");
    try {
      await shopApi.deleteItem(tenantId, item.id);
      setNotice("Artikel gelöscht.");
      setRevision((value) => value + 1);
    } catch (nextError) {
      setError(
        nextError instanceof Error
          ? nextError.message
          : "Der Artikel konnte nicht gelöscht werden.",
      );
    }
  };

  useEffect(() => {
    let active = true;
    shopApi
      .catalog(tenantId, canManage)
      .then((next) => active && setItems(next))
      .catch((nextError: Error) => active && setError(nextError.message));
    return () => {
      active = false;
    };
  }, [tenantId, canManage, revision]);

  const categories = useMemo(
    () =>
      [...new Set((items ?? []).flatMap((item) => itemCategories(item)))].sort(
        (a, b) => a.localeCompare(b, "de-CH"),
      ),
    [items],
  );
  const visible = (items ?? []).filter((item) => {
    const needle = query.trim().toLocaleLowerCase("de-CH");
    return (
      (category === "all" || itemCategories(item).includes(category)) &&
      (!loanOnly || item.kind === "loan") &&
      (showHidden || item.active) &&
      (!needle ||
        `${item.name} ${item.articleNumber ?? ""} ${item.description ?? ""} ${itemCategories(item).join(" ")}`
          .toLocaleLowerCase("de-CH")
          .includes(needle))
    );
  });

  // Gewählte Optionen je Artikel (werden beim Hinzufügen mit eingelegt).
  const [chosenOptions, setChosenOptions] = useState<Record<string, string[]>>(
    {},
  );
  const itemsById = useMemo(
    () => new Map((items ?? []).map((entry) => [entry.id, entry])),
    [items],
  );
  const [detailId, setDetailId] = useState<string | null>(null);
  const detailItem = detailId ? (itemsById.get(detailId) ?? null) : null;

  const add = (item: CatalogItem) => {
    const extras = (chosenOptions[item.id] ?? [])
      .map((id) => itemsById.get(id))
      .filter((entry): entry is CatalogItem => Boolean(entry));
    let next = cart;
    for (const entry of [item, ...extras]) {
      const existing = next.find((line) => line.item.id === entry.id);
      next = existing
        ? next.map((line) =>
            line.item.id === entry.id
              ? {
                  ...line,
                  quantity: Math.min(entry.maxQuantity, line.quantity + 1),
                }
              : line,
          )
        : [
            ...next,
            {
              item: entry,
              quantity: 1,
              ...(entry.kind === "loan" ? { loanFrom: todayIso() } : {}),
            },
          ];
    }
    onCartChange(next);
    setChosenOptions((current) => ({ ...current, [item.id]: [] }));
  };

  return (
    <div className="shop__layout">
      <div className="shop__catalog">
        <div className="shop__filters">
          <label className="shop__search">
            <Search aria-hidden="true" size={16} />
            <input
              aria-label="Artikel suchen"
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Artikel suchen, z. B. Ladekabel"
              type="search"
              value={query}
            />
          </label>
          <select
            aria-label="Kategorie"
            onChange={(event) => setCategory(event.target.value)}
            value={category}
          >
            <option value="all">Alle Kategorien</option>
            {categories.map((name) => (
              <option key={name} value={name}>
                {name}
              </option>
            ))}
          </select>
          <label className="shop__check shop__filter-check">
            <input
              checked={loanOnly}
              onChange={(event) => setLoanOnly(event.target.checked)}
              type="checkbox"
            />
            Nur Ausleihartikel
          </label>
          {canManage ? (
            <label className="shop__check shop__filter-check">
              <input
                checked={showHidden}
                onChange={(event) => setShowHidden(event.target.checked)}
                type="checkbox"
              />
              Ausgeblendete zeigen
            </label>
          ) : null}
        </div>
        <div className="shop__catalog-toolbar">
          {canManage ? (
            <div className="shop__manage-actions">
              <button
                className="secondary-button"
                onClick={() => openEditor({ kind: "categories" })}
                type="button"
              >
                <Pencil aria-hidden="true" size={15} /> Kategorien
              </button>
              <button
                className="secondary-button"
                onClick={() => setCadreOpen(true)}
                type="button"
              >
                <UserCog aria-hidden="true" size={15} /> Kaderstufen
              </button>
            </div>
          ) : null}
          <div
            aria-label="Ansicht"
            className="shop__layout-toggle"
            role="group"
          >
            <button
              aria-label="Kachelansicht"
              aria-pressed={layout === "grid"}
              onClick={() => setLayout("grid")}
              title="Kachelansicht"
              type="button"
            >
              <LayoutGrid aria-hidden="true" size={16} />
            </button>
            <button
              aria-label="Listenansicht"
              aria-pressed={layout === "list"}
              onClick={() => setLayout("list")}
              title="Listenansicht"
              type="button"
            >
              <List aria-hidden="true" size={16} />
            </button>
          </div>
        </div>
        {notice ? (
          <p className="form-success" role="status">
            {notice}
          </p>
        ) : null}
        {error ? <p className="form-error">{error}</p> : null}
        {items === null ? (
          <p className="empty-state">Katalog wird geladen …</p>
        ) : visible.length === 0 ? (
          <p className="empty-state">
            {items.length === 0
              ? "Im Shop sind noch keine Artikel verfügbar."
              : "Keine Artikel für diese Suche."}
          </p>
        ) : layout === "list" ? (
          <ul className="shop__catalog-list">
            {visible.map((item) => {
              const image = itemImage(item);
              const chosen = chosenOptions[item.id] ?? [];
              return (
                <li
                  className={`shop__catalog-row${item.active ? "" : " shop__catalog-row--hidden"}`}
                  key={item.id}
                >
                  <button
                    aria-label={`${item.name} anzeigen`}
                    className="shop__catalog-row-main"
                    onClick={() => setDetailId(item.id)}
                    type="button"
                  >
                    <span className="shop__catalog-thumb">
                      {image ? (
                        <img alt="" loading="lazy" src={image} />
                      ) : (
                        <PackageCheck aria-hidden="true" size={20} />
                      )}
                    </span>
                    <span className="shop__article-title">
                      <span className="shop__catalog-row-name">
                        {item.name}
                      </span>
                      <small className="shop__article-number">
                        {[
                          canManage && item.articleNumber
                            ? `Art.-Nr. ${item.articleNumber}`
                            : null,
                          itemCategories(item).join(" · "),
                        ]
                          .filter(Boolean)
                          .join(" · ")}
                      </small>
                    </span>
                  </button>
                  <div className="shop__catalog-row-badges">
                    {!item.active ? (
                      <span className="shop__hidden-badge shop__hidden-badge--inline">
                        Ausgeblendet
                      </span>
                    ) : null}
                    <ShopBadges item={item} />
                  </div>
                  <div className="shop__catalog-row-actions">
                    {canManage && item.canEdit !== false ? (
                      <>
                        <button
                          aria-label={`${item.name} bearbeiten`}
                          className="icon-button"
                          onClick={() => openEditor({ kind: "edit", item })}
                          title="Bearbeiten"
                          type="button"
                        >
                          <Pencil aria-hidden="true" size={15} />
                        </button>
                        <button
                          aria-label={`${item.name} löschen`}
                          className="icon-button"
                          onClick={() => void removeItem(item)}
                          title="Löschen"
                          type="button"
                        >
                          <Trash2 aria-hidden="true" size={15} />
                        </button>
                      </>
                    ) : null}
                    <button
                      className="primary-button"
                      disabled={!canOrder || !item.active}
                      onClick={() => add(item)}
                      type="button"
                    >
                      {item.kind === "loan" ? "Ausleihen" : "In den Warenkorb"}
                      {chosen.length > 0 ? ` (+${chosen.length})` : ""}
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>
        ) : (
          <ul className="shop__grid">
            {visible.map((item) => (
              <li
                className={`shop__card shop__card--clickable${item.active ? "" : " shop__card--hidden"}`}
                key={item.id}
                onClick={(event) => {
                  // Klick auf die Kachel öffnet den Artikel; Bedienelemente
                  // innerhalb der Kachel behalten ihre eigene Funktion.
                  if (
                    (event.target as HTMLElement).closest(
                      "button, input, label, a, summary, details",
                    )
                  ) {
                    return;
                  }
                  setDetailId(item.id);
                }}
              >
                <div className="shop__card-media">
                  <ShopImageGallery item={item} />
                  {!item.active ? (
                    <span className="shop__hidden-badge">Ausgeblendet</span>
                  ) : null}
                  {canManage && item.canEdit !== false ? (
                    <div className="shop__card-tools">
                      <button
                        aria-label={`${item.name} bearbeiten`}
                        onClick={() => openEditor({ kind: "edit", item })}
                        title="Bearbeiten"
                        type="button"
                      >
                        <Pencil aria-hidden="true" size={15} />
                      </button>
                      <button
                        aria-label={`${item.name} löschen`}
                        onClick={() => void removeItem(item)}
                        title="Löschen"
                        type="button"
                      >
                        <Trash2 aria-hidden="true" size={15} />
                      </button>
                    </div>
                  ) : null}
                </div>
                <div className="shop__card-body">
                  <p className="shop__category">
                    {itemCategories(item).join(" · ")}
                  </p>
                  <h2>{item.name}</h2>
                  {canManage && item.articleNumber ? (
                    <small className="shop__article-number">
                      Art.-Nr. {item.articleNumber}
                    </small>
                  ) : null}
                  {item.description ? (
                    <p className="shop__description shop__description--clamped">
                      {item.description}
                    </p>
                  ) : null}
                  <ShopBadges item={item} />
                </div>
                <ShopOptionsPicker
                  canOrder={canOrder}
                  chosen={chosenOptions[item.id] ?? []}
                  item={item}
                  itemsById={itemsById}
                  onChange={(ids) =>
                    setChosenOptions((current) => ({
                      ...current,
                      [item.id]: ids,
                    }))
                  }
                />
                <div className="shop__card-actions">
                  <button
                    className="secondary-button"
                    onClick={() => setDetailId(item.id)}
                    type="button"
                  >
                    Details
                  </button>
                  <button
                    className="primary-button"
                    disabled={!canOrder || !item.active}
                    onClick={() => add(item)}
                    type="button"
                  >
                    {item.kind === "loan" ? "Ausleihen" : "In den Warenkorb"}
                    {(chosenOptions[item.id] ?? []).length > 0
                      ? ` (+${(chosenOptions[item.id] ?? []).length})`
                      : ""}
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>
      <CartPanel
        canOrderForOthers={canOrderForOthers}
        cart={cart}
        onCartChange={onCartChange}
        onOrdered={onOrdered}
        tenantId={tenantId}
      />
      {detailItem ? (
        <ShopItemDialog
          canOrder={canOrder}
          chosen={chosenOptions[detailItem.id] ?? []}
          item={detailItem}
          itemsById={itemsById}
          onAdd={() => {
            add(detailItem);
            setDetailId(null);
          }}
          onChangeOptions={(ids) =>
            setChosenOptions((current) => ({
              ...current,
              [detailItem.id]: ids,
            }))
          }
          onClose={() => setDetailId(null)}
          onEdit={
            canManage && detailItem.canEdit !== false
              ? () => {
                  setDetailId(null);
                  openEditor({ kind: "edit", item: detailItem });
                }
              : undefined
          }
        />
      ) : null}
      {canManage && cadreOpen ? (
        <ShopCadreDialog
          onClose={(changed) => {
            setCadreOpen(false);
            if (changed) setNotice("Kaderstufen aktualisiert.");
          }}
          tenantId={tenantId}
        />
      ) : null}
      {canManage ? (
        <CatalogEditor
          departments={departments}
          onDone={(message) => {
            setEditorRequest(null);
            if (message) {
              setNotice(message);
              setRevision((value) => value + 1);
            }
          }}
          request={editorRequest}
          tenantId={tenantId}
        />
      ) : null}
    </div>
  );
}

function CartPanel({
  tenantId,
  cart,
  canOrderForOthers,
  onCartChange,
  onOrdered,
}: {
  tenantId: string;
  cart: CartLine[];
  canOrderForOthers: boolean;
  onCartChange: (cart: CartLine[]) => void;
  onOrdered: (orderId: string, forOther: boolean) => void;
}) {
  // Agents can place the order for an employee ("" = for myself).
  const [requesterId, setRequesterId] = useState("");
  const [people, setPeople] = useState<ShopPerson[] | null>(null);
  const forOther = canOrderForOthers && requesterId !== "";
  // Artikel, die für die gewählte Person (Kaderstufe) nicht freigegeben sind.
  const otherPerson = forOther
    ? (people ?? []).find((person) => person.id === requesterId)
    : undefined;
  const notForPerson = otherPerson
    ? cart.filter(
        (line) =>
          !visibleForCadre(
            line.item.visibleCadreLevels,
            otherPerson.cadreLevel ?? 0,
          ),
      )
    : [];
  const [deliveryMethod, setDeliveryMethod] = useState<"pickup" | "desk">(
    "pickup",
  );
  const [deliveryLocation, setDeliveryLocation] = useState("");
  const [neededBy, setNeededBy] = useState("");
  const [reason, setReason] = useState("");
  const [comment, setComment] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [requestId, setRequestId] = useState(newRequestId);
  const hasLoan = cart.some((line) => line.item.kind === "loan");
  const needsApproval = cart.some((line) => line.item.requiresApproval);
  // Der Grund ist nur Pflicht, wenn etwas anderes als Ausleihen bestellt wird.
  const reasonRequired = cart.some((line) => line.item.kind !== "loan");

  useEffect(() => {
    if (!canOrderForOthers || cart.length === 0 || people !== null) return;
    let active = true;
    shopApi
      .people(tenantId)
      .then((next) => active && setPeople(next))
      .catch(() => active && setPeople([]));
    return () => {
      active = false;
    };
  }, [canOrderForOthers, cart.length, people, tenantId]);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (cart.length === 0) return;
    setPending(true);
    setError("");
    try {
      const result = await shopApi.submit(tenantId, {
        clientRequestId: requestId,
        ...(forOther ? { requesterId } : {}),
        lines: cart.map((line) => ({
          catalogItemId: line.item.id,
          quantity: line.quantity,
          ...(line.item.kind === "loan"
            ? { loanFrom: line.loanFrom, loanUntil: line.loanUntil }
            : {}),
        })),
        deliveryMethod,
        deliveryLocation: deliveryMethod === "desk" ? deliveryLocation : null,
        neededBy: neededBy || null,
        reason: reason.trim() || null,
        comment: comment || null,
      });
      setRequestId(newRequestId());
      setReason("");
      setComment("");
      setNeededBy("");
      setRequesterId("");
      onOrdered(result.orderId, forOther);
    } catch (nextError) {
      setError(
        nextError instanceof Error
          ? nextError.message
          : "Die Bestellung ist fehlgeschlagen.",
      );
    } finally {
      setPending(false);
    }
  };

  return (
    <aside className="shop__cart" aria-label="Warenkorb">
      <h2>
        <ShoppingCart aria-hidden="true" size={18} /> Warenkorb
      </h2>
      {cart.length === 0 ? (
        <p className="shop__muted">Noch keine Artikel ausgewählt.</p>
      ) : (
        <form
          className="shop__cart-form"
          onSubmit={(event) => void submit(event)}
        >
          {canOrderForOthers ? (
            <ShopPersonPicker
              onChange={setRequesterId}
              people={people ?? []}
              value={requesterId}
            />
          ) : null}
          {otherPerson && notForPerson.length > 0 ? (
            <p className="shop__cadre-warning" role="status">
              Nicht für {otherPerson.name}
              {otherPerson.cadreLevel
                ? ` (Kaderstufe ${otherPerson.cadreLevel})`
                : " (kein Kader)"}{" "}
              freigegeben:{" "}
              {notForPerson.map((line) => line.item.name).join(", ")}.{" "}
              {tn(
                "Du kannst trotzdem bestellen.",
                "Sie können trotzdem bestellen.",
              )}
            </p>
          ) : null}
          <ul className="shop__cart-lines">
            {cart.map((line) => (
              <li key={line.item.id}>
                <span>{line.item.name}</span>
                <div className="shop__qty">
                  <button
                    aria-label={`${line.item.name}: eins weniger`}
                    className="icon-button"
                    onClick={() =>
                      onCartChange(
                        line.quantity <= 1
                          ? cart.filter(
                              (candidate) => candidate.item.id !== line.item.id,
                            )
                          : cart.map((candidate) =>
                              candidate.item.id === line.item.id
                                ? {
                                    ...candidate,
                                    quantity: candidate.quantity - 1,
                                  }
                                : candidate,
                            ),
                      )
                    }
                    type="button"
                  >
                    {line.quantity <= 1 ? (
                      <Trash2 size={15} />
                    ) : (
                      <Minus size={15} />
                    )}
                  </button>
                  <strong>{line.quantity}</strong>
                  <button
                    aria-label={`${line.item.name}: eins mehr`}
                    className="icon-button"
                    disabled={line.quantity >= line.item.maxQuantity}
                    onClick={() =>
                      onCartChange(
                        cart.map((candidate) =>
                          candidate.item.id === line.item.id
                            ? { ...candidate, quantity: candidate.quantity + 1 }
                            : candidate,
                        ),
                      )
                    }
                    type="button"
                  >
                    <Plus size={15} />
                  </button>
                </div>
                {line.item.kind === "loan" ? (
                  <div className="shop__loan-dates">
                    <label>
                      Ausleihe ab
                      <input
                        min={todayIso()}
                        onChange={(event) =>
                          onCartChange(
                            cart.map((candidate) =>
                              candidate.item.id === line.item.id
                                ? {
                                    ...candidate,
                                    loanFrom: event.target.value,
                                    loanUntil:
                                      candidate.loanUntil &&
                                      candidate.loanUntil < event.target.value
                                        ? ""
                                        : candidate.loanUntil,
                                  }
                                : candidate,
                            ),
                          )
                        }
                        required
                        type="date"
                        value={line.loanFrom ?? ""}
                      />
                    </label>
                    <label>
                      Rückgabe bis
                      <input
                        max={addDaysIso(line.loanFrom, line.item.maxLoanDays)}
                        min={line.loanFrom || todayIso()}
                        onChange={(event) =>
                          onCartChange(
                            cart.map((candidate) =>
                              candidate.item.id === line.item.id
                                ? {
                                    ...candidate,
                                    loanUntil: event.target.value,
                                  }
                                : candidate,
                            ),
                          )
                        }
                        required
                        type="date"
                        value={line.loanUntil ?? ""}
                      />
                    </label>
                  </div>
                ) : null}
              </li>
            ))}
          </ul>
          <fieldset className="shop__delivery">
            <legend>Übergabe</legend>
            <label>
              <input
                checked={deliveryMethod === "pickup"}
                name="delivery"
                onChange={() => setDeliveryMethod("pickup")}
                type="radio"
              />
              Abholung beim Support
            </label>
            <label>
              <input
                checked={deliveryMethod === "desk"}
                name="delivery"
                onChange={() => setDeliveryMethod("desk")}
                type="radio"
              />
              {forOther ? "An den Arbeitsplatz" : "An meinen Arbeitsplatz"}
            </label>
          </fieldset>
          {deliveryMethod === "desk" ? (
            <label>
              Arbeitsplatz / Raum
              <input
                maxLength={200}
                onChange={(event) => setDeliveryLocation(event.target.value)}
                placeholder="z. B. Büro 2.14"
                required
                value={deliveryLocation}
              />
            </label>
          ) : null}
          {!hasLoan ? (
            <label>
              Benötigt bis (optional)
              <input
                min={todayIso()}
                onChange={(event) => setNeededBy(event.target.value)}
                type="date"
                value={neededBy}
              />
            </label>
          ) : null}
          <label>
            {reasonRequired
              ? "Grund der Bestellung"
              : "Grund der Bestellung (optional)"}
            <textarea
              maxLength={500}
              minLength={reasonRequired ? 3 : undefined}
              onChange={(event) => setReason(event.target.value)}
              placeholder="Wozu wird der Artikel benötigt?"
              required={reasonRequired}
              rows={2}
              value={reason}
            />
          </label>
          <label>
            Bemerkung (optional)
            <textarea
              maxLength={2000}
              onChange={(event) => setComment(event.target.value)}
              rows={3}
              value={comment}
            />
          </label>
          {needsApproval ? (
            <p className="shop__hint">
              {forOther
                ? "Mindestens ein Artikel braucht die Freigabe der vorgesetzten Person der bestellenden Person."
                : tn(
                    "Mindestens ein Artikel braucht die Freigabe deiner vorgesetzten Person.",
                    "Mindestens ein Artikel braucht die Freigabe Ihrer vorgesetzten Person.",
                  )}
            </p>
          ) : null}
          {error ? (
            <p className="form-error" role="alert">
              {error}
            </p>
          ) : null}
          <button
            className="primary-button"
            disabled={
              pending ||
              (reasonRequired && reason.trim().length < 3) ||
              cart.some(
                (line) =>
                  line.item.kind === "loan" &&
                  (!line.loanFrom || !line.loanUntil),
              ) ||
              (!reasonRequired &&
                reason.trim().length > 0 &&
                reason.trim().length < 3)
            }
            type="submit"
          >
            {pending
              ? "Wird bestellt …"
              : needsApproval
                ? "Zur Freigabe senden"
                : forOther
                  ? "Für diese Person bestellen"
                  : "Jetzt bestellen"}
          </button>
        </form>
      )}
    </aside>
  );
}

function OrderList({
  tenantId,
  scope,
  onOpen,
}: {
  tenantId: string;
  scope: "mine" | "approvals" | "all";
  onOpen: (orderId: string) => void;
}) {
  const [filter, setFilter] = useState(scope === "all" ? "open" : "");
  const [orders, setOrders] = useState<OrderSummary[] | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    let active = true;
    setOrders(null);
    shopApi
      .orders(tenantId, scope, filter || undefined)
      .then((next) => active && setOrders(next))
      .catch((nextError: Error) => active && setError(nextError.message));
    return () => {
      active = false;
    };
  }, [filter, scope, tenantId]);

  return (
    <div className="shop__orders">
      {scope !== "approvals" ? (
        <div className="shop__filters">
          <select
            aria-label="Status"
            onChange={(event) => setFilter(event.target.value)}
            value={filter}
          >
            <option value="">Alle</option>
            <option value="open">Offen</option>
            {scope === "all" ? (
              <option value="pending_approval">Wartet auf Freigabe</option>
            ) : null}
            {scope === "all" ? (
              <option value="submitted">Neu eingegangen</option>
            ) : null}
            {scope === "all" ? (
              <option value="ready">Bereit zur Abholung</option>
            ) : null}
            <option value="loaned">Ausgeliehen</option>
            <option value="closed">Abgeschlossen</option>
          </select>
        </div>
      ) : null}
      {error ? <p className="form-error">{error}</p> : null}
      {orders === null ? (
        <p className="empty-state">Bestellungen werden geladen …</p>
      ) : orders.length === 0 ? (
        <p className="empty-state">
          {scope === "approvals"
            ? tn(
                "Keine Bestellungen warten auf deine Freigabe.",
                "Keine Bestellungen warten auf Ihre Freigabe.",
              )
            : "Keine Bestellungen."}
        </p>
      ) : (
        <ul className="shop__order-list">
          {orders.map((order) => (
            <li key={order.id}>
              <button
                className="shop__order-row"
                onClick={() => onOpen(order.id)}
                type="button"
              >
                <span className="shop__order-number">{order.orderNumber}</span>
                <span className="shop__order-items">{order.itemsLabel}</span>
                {scope !== "mine" ? (
                  <span className="shop__muted">{order.requesterName}</span>
                ) : null}
                <span className="shop__muted">
                  {formatDate(order.createdAt)}
                </span>
                <span
                  className={`shop__status shop__status--${order.overdue ? "overdue" : order.status}`}
                >
                  {order.overdue
                    ? "Überfällig"
                    : ORDER_STATUS_LABEL[order.status]}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function OrderDialog({
  tenantId,
  orderId,
  onClose,
  onChanged,
}: {
  tenantId: string;
  orderId: string;
  onClose: () => void;
  onChanged: () => void;
}) {
  const [order, setOrder] = useState<OrderDetail | null>(null);
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  const [note, setNote] = useState("");
  const [choices, setChoices] = useState<
    Record<
      string,
      { locationId?: string | undefined; serialUnitId?: string | undefined }
    >
  >({});

  const load = useCallback(() => {
    shopApi
      .order(tenantId, orderId)
      .then((next) => {
        setOrder(next);
        setError("");
      })
      .catch((nextError: Error) => setError(nextError.message));
  }, [orderId, tenantId]);

  useEffect(() => {
    load();
  }, [load]);

  const run = async (
    action: OrderAction,
    extra: Record<string, unknown> = {},
  ) => {
    if (!order) return;
    let reason: string | null = null;
    if (action === "reject" || action === "reject_approval") {
      reason = await promptDialog("Grund für die Ablehnung:");
      if (!reason?.trim()) return;
    }
    if (
      action === "cancel" &&
      !(await confirmDialog("Bestellung wirklich stornieren?"))
    )
      return;
    setPending(true);
    setError("");
    try {
      await shopApi.update(tenantId, order.id, action, {
        ...(reason ? { reason } : {}),
        ...extra,
      });
      setNote("");
      load();
      onChanged();
    } catch (nextError) {
      setError(
        nextError instanceof Error
          ? nextError.message
          : "Die Aktion ist fehlgeschlagen.",
      );
    } finally {
      setPending(false);
    }
  };

  const lineChoices = () =>
    (order?.lines ?? []).map((line) => ({
      lineId: line.id,
      locationId: choices[line.id]?.locationId ?? null,
      serialUnitId: choices[line.id]?.serialUnitId ?? null,
    }));

  const status = order?.status;
  const process = order?.permissions.canProcess ?? false;
  const handOutPossible =
    process &&
    (status === "submitted" || status === "in_progress" || status === "ready");

  return (
    <div
      className="contracts__dialog-backdrop"
      role="presentation"
      onClick={onClose}
    >
      <div
        aria-labelledby="shop-order-title"
        aria-modal="true"
        className="contracts__editor-dialog shop__dialog"
        onClick={(event) => event.stopPropagation()}
        role="dialog"
      >
        <header className="panel-heading">
          <div>
            <p className="eyebrow">Bestellung</p>
            <h2 id="shop-order-title">{order?.orderNumber ?? "…"}</h2>
          </div>
          <button
            aria-label="Schliessen"
            className="icon-button"
            onClick={onClose}
            type="button"
          >
            <X size={18} />
          </button>
        </header>
        {error ? (
          <p className="form-error" role="alert">
            {error}
          </p>
        ) : null}
        {!order ? (
          <p className="empty-state">Wird geladen …</p>
        ) : (
          <>
            <p>
              <span
                className={`shop__status shop__status--${order.overdue ? "overdue" : order.status}`}
              >
                {order.overdue
                  ? "Überfällig"
                  : ORDER_STATUS_LABEL[order.status]}
              </span>
            </p>
            <dl className="shop__facts">
              <div>
                <dt>{order.placedByName ? "Bestellt für" : "Bestellt von"}</dt>
                <dd>{order.requesterName ?? "–"}</dd>
              </div>
              {order.placedByName ? (
                <div>
                  <dt>Erfasst von</dt>
                  <dd>{order.placedByName}</dd>
                </div>
              ) : null}
              {order.source?.type === "security_case" ? (
                <div>
                  <dt>Herkunft</dt>
                  <dd>
                    Phishing-/Junk-Fall
                    {order.source.reference
                      ? ` ${order.source.reference}`
                      : ""}{" "}
                    (ohne Genehmigung)
                  </dd>
                </div>
              ) : null}
              <div>
                <dt>Bestellt am</dt>
                <dd>{formatDate(order.createdAt)}</dd>
              </div>
              <div>
                <dt>Übergabe</dt>
                <dd>
                  {order.deliveryMethod === "desk"
                    ? `Arbeitsplatz: ${order.deliveryLocation ?? "–"}`
                    : "Abholung beim Support"}
                </dd>
              </div>
              {order.loanFrom ? (
                <div>
                  <dt>Ausleihe</dt>
                  <dd>
                    {formatDate(order.loanFrom)} – {formatDate(order.loanUntil)}
                  </dd>
                </div>
              ) : null}
              {order.neededBy ? (
                <div>
                  <dt>Benötigt bis</dt>
                  <dd>{formatDate(order.neededBy)}</dd>
                </div>
              ) : null}
              {order.approverName || order.approvedByName ? (
                <div>
                  <dt>Freigabe</dt>
                  <dd>
                    {order.approvedByName
                      ? `Freigegeben von ${order.approvedByName}`
                      : `Bei ${order.approverName}`}
                  </dd>
                </div>
              ) : null}
              {order.decisionReason ? (
                <div>
                  <dt>Begründung</dt>
                  <dd>{order.decisionReason}</dd>
                </div>
              ) : null}
              {order.reason ? (
                <div>
                  <dt>Grund der Bestellung</dt>
                  <dd>{order.reason}</dd>
                </div>
              ) : null}
              {order.comment ? (
                <div>
                  <dt>Bemerkung</dt>
                  <dd>{order.comment}</dd>
                </div>
              ) : null}
            </dl>
            <ProjectLinkCard
              compact
              heading="Projekt"
              targetId={orderId}
              targetKind="shop_order"
              tenantId={tenantId}
            />

            <h3>Artikel</h3>
            <ul className="shop__lines">
              {order.lines.map((line) => (
                <li key={line.id}>
                  <div className="shop__line-thumb" aria-hidden="true">
                    {line.imageUrl ? (
                      <img alt="" src={line.imageUrl} />
                    ) : (
                      <PackageCheck size={20} strokeWidth={1.5} />
                    )}
                  </div>
                  <div className="shop__line-body">
                    <strong>
                      {line.quantity}× {line.itemName}
                    </strong>
                    {line.loanFrom && line.loanUntil ? (
                      <span className="shop__line-internal">
                        Ausleihe {formatDate(line.loanFrom)} –{" "}
                        {formatDate(line.loanUntil)}
                      </span>
                    ) : null}
                    {line.articleNumber || line.supplierUrl ? (
                      <span className="shop__line-internal">
                        {line.articleNumber
                          ? `Art.-Nr. ${line.articleNumber}`
                          : null}
                        {line.articleNumber && line.supplierUrl ? " · " : null}
                        {line.supplierUrl ? (
                          <a
                            href={line.supplierUrl}
                            rel="noopener noreferrer"
                            target="_blank"
                          >
                            Beim Lieferanten ansehen
                          </a>
                        ) : null}
                      </span>
                    ) : null}
                    <span className="shop__muted">
                      {line.kind === "loan" ? " · Ausleihe" : ""}
                      {line.status === "reserved"
                        ? " · reserviert"
                        : line.status === "backorder"
                          ? ` · ${procurementLabel(line) ?? "nicht an Lager"}`
                          : line.status === "issued"
                            ? " · ausgegeben"
                            : line.status === "returned"
                              ? " · zurück"
                              : ""}
                    </span>
                  </div>
                  {handOutPossible && line.stock && line.status !== "issued" ? (
                    <div className="shop__row">
                      <select
                        aria-label={`Lagerort für ${line.itemName}`}
                        onChange={(event) =>
                          setChoices((current) => ({
                            ...current,
                            [line.id]: {
                              ...current[line.id],
                              locationId: event.target.value || undefined,
                            },
                          }))
                        }
                        value={
                          choices[line.id]?.locationId ?? line.locationId ?? ""
                        }
                      >
                        <option value="">Lagerort automatisch</option>
                        {line.stock.locations.map((location) => (
                          <option key={location.id} value={location.id}>
                            {location.name} ({location.available} frei)
                          </option>
                        ))}
                      </select>
                      {line.stock.trackingMode === "serial" ? (
                        <select
                          aria-label={`Seriennummer für ${line.itemName}`}
                          onChange={(event) =>
                            setChoices((current) => ({
                              ...current,
                              [line.id]: {
                                ...current[line.id],
                                serialUnitId: event.target.value || undefined,
                              },
                            }))
                          }
                          value={choices[line.id]?.serialUnitId ?? ""}
                        >
                          <option value="">Seriennummer wählen</option>
                          {line.stock.serialUnits.map((serial) => (
                            <option key={serial.id} value={serial.id}>
                              {serial.serialNumber}
                            </option>
                          ))}
                        </select>
                      ) : null}
                    </div>
                  ) : null}
                </li>
              ))}
            </ul>

            <div className="form-actions shop__actions">
              {order.permissions.canApprove ? (
                <>
                  <button
                    className="primary-button"
                    disabled={pending}
                    onClick={() => void run("approve")}
                    type="button"
                  >
                    Freigeben
                  </button>
                  <button
                    className="danger-button"
                    disabled={pending}
                    onClick={() => void run("reject_approval")}
                    type="button"
                  >
                    Ablehnen
                  </button>
                </>
              ) : null}
              {process && status === "submitted" ? (
                <button
                  className="secondary-button"
                  disabled={pending}
                  onClick={() => void run("accept")}
                  type="button"
                >
                  In Bearbeitung nehmen
                </button>
              ) : null}
              {process &&
              order.deliveryMethod === "pickup" &&
              (status === "submitted" || status === "in_progress") ? (
                <button
                  className="secondary-button"
                  disabled={pending}
                  onClick={() => void run("ready")}
                  type="button"
                >
                  Bereit zur Abholung
                </button>
              ) : null}
              {handOutPossible ? (
                <button
                  className="primary-button"
                  disabled={pending}
                  onClick={() => void run("issue", { lines: lineChoices() })}
                  type="button"
                >
                  Ausgeben &amp; aus Lager buchen
                </button>
              ) : null}
              {process && status === "loaned" ? (
                <button
                  className="primary-button"
                  disabled={pending}
                  onClick={() => void run("return", { lines: lineChoices() })}
                  type="button"
                >
                  Rückgabe erfassen
                </button>
              ) : null}
              {process &&
              status &&
              ["submitted", "in_progress", "ready"].includes(status) ? (
                <button
                  className="danger-button"
                  disabled={pending}
                  onClick={() => void run("reject")}
                  type="button"
                >
                  Ablehnen
                </button>
              ) : null}
              {order.permissions.canCancel && order.permissions.isRequester ? (
                <button
                  className="secondary-button"
                  disabled={pending}
                  onClick={() => void run("cancel")}
                  type="button"
                >
                  Stornieren
                </button>
              ) : null}
            </div>

            <h3>Verlauf</h3>
            <ol className="shop__timeline">
              {order.events.map((event) => (
                <li key={event.id}>
                  <strong>{EVENT_LABEL[event.type] ?? event.type}</strong>
                  {event.internal ? (
                    <span className="shop__badge">intern</span>
                  ) : null}
                  <span className="shop__muted">
                    {" "}
                    · {event.actorName ?? "System"} ·{" "}
                    {formatDate(event.createdAt)}
                  </span>
                  {event.note ? <p>{event.note}</p> : null}
                </li>
              ))}
            </ol>
            {process || order.permissions.isRequester ? (
              <form
                className="shop__note"
                onSubmit={(event) => {
                  event.preventDefault();
                  if (note.trim())
                    void run("note", {
                      note,
                      internal: process && !order.permissions.isRequester,
                    });
                }}
              >
                <label>
                  {process && !order.permissions.isRequester
                    ? "Interne Notiz"
                    : "Nachricht an den Support"}
                  <textarea
                    maxLength={2000}
                    onChange={(event) => setNote(event.target.value)}
                    rows={2}
                    value={note}
                  />
                </label>
                <button
                  className="secondary-button"
                  disabled={pending || !note.trim()}
                  type="submit"
                >
                  Hinzufügen
                </button>
              </form>
            ) : null}
          </>
        )}
      </div>
    </div>
  );
}

type Draft = {
  id?: string;
  name: string;
  description: string;
  /** Technische Angaben (Schlüssel siehe SPEC_FIELDS). */
  specifications: Record<string, string>;
  category: string;
  /** Gewählte Kategorien (die erste ist die Hauptkategorie). */
  categoryIds: string[];
  /** Name of a category to create on save ("" = none). */
  newCategory: string;
  articleNumber: string;
  supplierUrl: string;
  kind: "order" | "loan";
  requiresApproval: boolean;
  maxQuantity: number;
  maxLoanDays: string;
  /** Anzahl Stück zum Ausleihen (ohne Lageranbindung). */
  loanQuantity: string;
  inventoryItemId: string;
  /** Artikel, die dazu bestellt werden können (Optionen). */
  optionItemIds: string[];
  active: boolean;
  /** Kaderstufen, die den Artikel sehen (leer: alle Mitarbeitenden). */
  visibleCadreLevels: number[];
  sortOrder: number;
  /** Saved photos that stay. */
  images: { id: string; url: string }[];
  /** Saved photos to delete on save. */
  removedImageIds: string[];
  /** New photos to upload on save. */
  newFiles: File[];
  /** Inventory photo shown when the article has no own photos. */
  fallbackImageUrl: string | null;
  /** Abteilung des Artikels ("" = noch nicht gewählt bzw. für alle). */
  departmentId: string;
  /** Lager-Modus: wird der Artikel im Shop angeboten? */
  inShop: boolean;
  /** Lager-Modus: zum Bestellen und/oder zum Ausleihen anbieten. */
  offerOrder: boolean;
  offerLoan: boolean;
  /** Lager-Modus: bestehende Shop-Artikel je Art (Bestellen / Ausleihen). */
  orderRowId: string;
  loanRowId: string;
  /** Lager-Modus: Einheit, Bestände und Lagerort. */
  unit: string;
  minimumStock: string;
  targetStock: string;
  stockQuantity: string;
  locationId: string;
};

const MAX_IMAGES = 5;
/** Select value: create the stock article together with the shop article. */
const NEW_STOCK_ITEM = "__new__";
const IMAGE_TYPES = ["image/jpeg", "image/png", "image/webp"];
const MAX_IMAGE_BYTES = 3 * 1024 * 1024;

const MAX_IMAGE_EDGE = 1600;

function loadImage(file: File): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const image = new Image();
    image.onload = () => {
      URL.revokeObjectURL(url);
      resolve(image);
    };
    image.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error("unreadable"));
    };
    image.src = url;
  });
}

/**
 * Makes any photo the browser can read upload-ready: large or unusual images
 * (e.g. phone photos, HEIC on Safari) are scaled to max. 1600 px and saved
 * as JPEG, so they stay well below the 3 MB limit.
 */
async function prepareImage(file: File): Promise<File> {
  if (!file.type.startsWith("image/") && file.type !== "") {
    throw new Error(`«${file.name}» ist kein Foto.`);
  }
  let image: HTMLImageElement;
  try {
    image = await loadImage(file);
  } catch {
    throw new Error(
      `«${file.name}» kann nicht gelesen werden. Bitte JPG, PNG oder WebP verwenden.`,
    );
  }
  const scale = Math.min(
    1,
    MAX_IMAGE_EDGE / Math.max(image.naturalWidth, image.naturalHeight),
  );
  if (
    scale === 1 &&
    IMAGE_TYPES.includes(file.type) &&
    file.size <= MAX_IMAGE_BYTES
  ) {
    return file;
  }
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
  canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Das Foto konnte nicht verarbeitet werden.");
  context.fillStyle = "#ffffff";
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.drawImage(image, 0, 0, canvas.width, canvas.height);
  const blob = await new Promise<Blob | null>((resolve) =>
    canvas.toBlob(resolve, "image/jpeg", 0.85),
  );
  if (!blob || blob.size > MAX_IMAGE_BYTES) {
    throw new Error(`«${file.name}» ist zu gross.`);
  }
  const name = file.name.replace(/\.[^.]+$/, "") || "foto";
  return new File([blob], `${name}.jpg`, { type: "image/jpeg" });
}

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result ?? "");
      resolve(result.slice(result.indexOf(",") + 1));
    };
    reader.onerror = () =>
      reject(new Error("Das Foto konnte nicht gelesen werden."));
    reader.readAsDataURL(file);
  });
}

const EMPTY_DRAFT: Draft = {
  name: "",
  description: "",
  specifications: {},
  category: "",
  categoryIds: [],
  newCategory: "",
  articleNumber: "",
  supplierUrl: "",
  kind: "order",
  requiresApproval: false,
  maxQuantity: 2,
  maxLoanDays: "14",
  loanQuantity: "",
  inventoryItemId: "",
  optionItemIds: [],
  active: true,
  visibleCadreLevels: [],
  sortOrder: 0,
  images: [],
  removedImageIds: [],
  newFiles: [],
  fallbackImageUrl: null,
  departmentId: "",
  inShop: true,
  offerOrder: true,
  offerLoan: false,
  orderRowId: "",
  loanRowId: "",
  unit: "stk",
  minimumStock: "0",
  targetStock: "0",
  stockQuantity: "0",
  locationId: "",
};

/** Optionen eines Artikels wählen, mit Suche über alle Artikel. */
function OptionsEditor({
  candidates,
  onChange,
  selected,
}: {
  candidates: CatalogItem[];
  onChange: (ids: string[]) => void;
  selected: string[];
}) {
  const [query, setQuery] = useState("");
  const needle = query.trim().toLocaleLowerCase("de-CH");
  const matches = (
    needle
      ? candidates.filter((other) =>
          `${other.name} ${itemCategories(other).join(" ")} ${other.articleNumber ?? ""}`
            .toLocaleLowerCase("de-CH")
            .includes(needle),
        )
      : candidates
  )
    // Bereits gewählte Artikel zuerst, damit sie nicht verschwinden.
    .sort(
      (left, right) =>
        Number(selected.includes(right.id)) -
        Number(selected.includes(left.id)),
    );
  // Es werden höchstens fünf Artikel gezeigt; die Suche grenzt den Rest ein.
  const visible = matches.slice(0, 5);
  return (
    <fieldset className="shop__options-editor">
      <legend>
        Optionen (dazu bestellbar)
        {selected.length > 0 ? ` · ${selected.length} gewählt` : ""}
      </legend>
      <p className="shop__options-hint">
        {/* formality-ok: «Sie» bezieht sich auf die Artikel */}
        Diese Artikel werden beim Bestellen dieses Artikels zur Auswahl
        angeboten, z. B. die Ladestation beim Headset. Sie bleiben zusätzlich
        einzeln bestellbar.
      </p>
      {candidates.length === 0 ? (
        <p className="shop__options-hint">
          Es gibt noch keine weiteren Artikel.
        </p>
      ) : (
        <>
          <label className="shop__search">
            <Search aria-hidden="true" size={16} />
            <input
              aria-label="Artikel für Optionen suchen"
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Artikel suchen …"
              type="search"
              value={query}
            />
          </label>
          {visible.length === 0 ? (
            <p className="shop__options-hint">Keine Artikel gefunden.</p>
          ) : (
            <ul>
              {visible.map((other) => {
                const checked = selected.includes(other.id);
                return (
                  <li key={other.id}>
                    <label>
                      <input
                        checked={checked}
                        disabled={!checked && selected.length >= 10}
                        onChange={() =>
                          onChange(
                            checked
                              ? selected.filter((id) => id !== other.id)
                              : [...selected, other.id],
                          )
                        }
                        type="checkbox"
                      />
                      {other.name}
                      {!other.active ? " (ausgeblendet)" : ""}
                    </label>
                  </li>
                );
              })}
            </ul>
          )}
          {matches.length > visible.length ? (
            <p className="shop__options-hint">
              {matches.length - visible.length} weitere Artikel – Suche
              eingrenzen, um sie zu finden.
            </p>
          ) : null}
        </>
      )}
    </fieldset>
  );
}

/** What the catalog asks the article editor to open. */
/** Lager-Artikel, der im gemeinsamen Artikelformular bearbeitet wird. */
export type StockEditorItem = {
  id: string;
  name: string;
  articleNumber: string | null;
  unit: string;
  minQuantity: number;
  targetQuantity: number;
  loanItem: boolean;
  /** Wird nicht mehr bestellt (Auslaufartikel). */
  discontinued: boolean;
  /** Nachfolgeartikel eines Auslaufartikels. */
  successorItemId: string | null;
  physicalQuantity: number;
  /** Einziger Lagerort mit Bestand (null: keiner oder mehrere). */
  locationId: string | null;
  hasPrimaryImage: boolean;
  departmentId: string | null;
};

export type StockItemValues = {
  articleNumber: string;
  name: string;
  /** Leer lassen = unverändert (bei Neuanlage Pflicht). */
  category?: string;
  unit: string;
  minimumStock: number;
  targetStock: number;
  loanItem: boolean;
  discontinued: boolean;
  successorItemId: string | null;
  departmentId?: string;
};

/**
 * Das Artikelformular des Shops, geöffnet aus dem Lager: gleiche Felder, dazu
 * die Lagerangaben. Die Lagerzugriffe liefert das Lager (kein Import dorthin).
 */
export type StockEditor = {
  item: StockEditorItem | null;
  locations: { id: string; name: string }[];
  /** Andere aktive Lagerartikel, wählbar als Nachfolgeartikel. */
  successorOptions: { id: string; label: string }[];
  api: {
    saveItem: (
      values: StockItemValues,
      itemId: string | null,
    ) => Promise<string>;
    postStock: (input: {
      itemId: string;
      locationId: string;
      delta: number;
    }) => Promise<void>;
    /** Umlagerung des gesamten Bestands an einen anderen Lagerort. */
    moveStock: (input: {
      itemId: string;
      fromLocationId: string;
      toLocationId: string;
      quantity: number;
    }) => Promise<void>;
    uploadImage: (itemId: string, file: File) => Promise<void>;
    deleteImage: (itemId: string) => Promise<void>;
    loadImageUrl: (itemId: string) => Promise<string | null>;
    /** «in_use»: hat Bewegungen oder Reservationen, nur archivierbar. */
    deleteItem: (itemId: string) => Promise<"deleted" | "in_use">;
    archiveItem: (itemId: string) => Promise<void>;
  };
};

/** Schieber mit Beschriftung (statt Checkbox). */
function SwitchField({
  checked,
  disabled,
  hint,
  label,
  onChange,
}: {
  checked: boolean;
  disabled?: boolean;
  hint?: string;
  label: string;
  onChange: (checked: boolean) => void;
}) {
  return (
    <div className="switch-field">
      <button
        aria-checked={checked}
        aria-label={label}
        className={`switch-field__slider${checked ? " is-on" : ""}`}
        disabled={disabled}
        onClick={() => onChange(!checked)}
        role="switch"
        type="button"
      >
        <span />
      </button>
      <span className="switch-field__text">
        <strong>{label}</strong>
        {hint ? <small>{hint}</small> : null}
      </span>
    </div>
  );
}

export type EditorRequest =
  | { kind: "new"; nonce: number }
  | { kind: "edit"; item: CatalogItem; nonce: number }
  | { kind: "categories"; nonce: number }
  /** Lager-Modus: neuer (stock.item = null) oder bestehender Lagerartikel. */
  | { kind: "stock"; nonce: number };

function draftFromItem(item: CatalogItem): Draft {
  return {
    id: item.id,
    name: item.name,
    description: item.description ?? "",
    specifications: { ...(item.specifications ?? {}) },
    category: item.category,
    categoryIds:
      item.categoryIds && item.categoryIds.length > 0
        ? item.categoryIds
        : item.categoryId
          ? [item.categoryId]
          : [],
    newCategory: "",
    articleNumber: item.articleNumber ?? "",
    supplierUrl: item.supplierUrl ?? "",
    kind: item.kind,
    requiresApproval: item.requiresApproval,
    maxQuantity: item.maxQuantity,
    maxLoanDays: item.maxLoanDays ? String(item.maxLoanDays) : "",
    inventoryItemId: item.inventoryItemId ?? "",
    loanQuantity:
      item.loanQuantity !== null && item.loanQuantity !== undefined
        ? String(item.loanQuantity)
        : "",
    optionItemIds: item.optionItemIds ?? [],
    active: item.active,
    visibleCadreLevels: item.visibleCadreLevels ?? [],
    sortOrder: item.sortOrder,
    images: item.images ?? [],
    removedImageIds: [],
    newFiles: [],
    fallbackImageUrl: (item.images ?? []).length === 0 ? item.imageUrl : null,
    departmentId: item.departmentId ?? "",
    inShop: true,
    offerOrder: item.kind !== "loan",
    offerLoan: item.kind === "loan",
    orderRowId: "",
    loanRowId: "",
    unit: "stk",
    minimumStock: "0",
    targetStock: "0",
    stockQuantity: "0",
    locationId: "",
  };
}

/** Vorschau der Artikelkarte neben dem Formular. */
function ArticlePreview({
  articleNumber,
  category,
  coverUrl,
  inShop,
  loan,
  order,
  name,
  stockLine,
}: {
  articleNumber: string;
  category: string;
  coverUrl: string | null | undefined;
  inShop: boolean;
  loan: boolean;
  /** Nur im Lager-Formular: auch zum Bestellen angeboten. */
  order?: boolean | undefined;
  name: string;
  stockLine: string;
}) {
  return (
    <div className="article-editor__preview">
      <div className="article-editor__cover">
        {coverUrl ? <img alt="" src={coverUrl} /> : <span>Noch kein Bild</span>}
      </div>
      <div className="article-editor__preview-meta">
        <strong>{name.trim() || "Neuer Artikel"}</strong>
        <small>
          {[articleNumber.trim(), category].filter(Boolean).join(" · ") ||
            "Artikelnummer und Kategorie fehlen noch"}
        </small>
        <div className="article-editor__chips">
          {loan ? (
            <span className="article-editor__pill article-editor__pill--loan">
              Ausleihartikel
            </span>
          ) : null}
          {order !== undefined ? (
            order ? (
              <span className="article-editor__pill article-editor__pill--shop">
                Bestellartikel
              </span>
            ) : null
          ) : null}
          {order === undefined || !inShop ? (
            <span
              className={`article-editor__pill ${inShop ? "article-editor__pill--shop" : "article-editor__pill--off"}`}
            >
              {inShop ? "Im Shop" : "Nur im Lager"}
            </span>
          ) : null}
        </div>
        {stockLine ? <small>{stockLine}</small> : null}
      </div>
    </div>
  );
}

/**
 * Article editor and category management, opened from the catalog. Reports
 * a success message (or null when nothing changed) through onDone.
 */
/**
 * Software hat keinen Lagerbestand: Ist die Kategorie «Software» gewählt (oder
 * neu eingetippt), gibt es weder Mindest- noch Zielbestand.
 */
function isSoftwareArticle(
  categoryIds: readonly string[],
  categories: readonly { id: string; name: string }[],
  typedCategory: string,
): boolean {
  const isSoftware = (name: string) => name.trim().toLowerCase() === "software";
  return (
    isSoftware(typedCategory) ||
    categoryIds.some((id) =>
      isSoftware(categories.find((entry) => entry.id === id)?.name ?? ""),
    )
  );
}

export function CatalogEditor({
  tenantId,
  departments,
  request,
  onDone,
  stock,
}: {
  tenantId: string;
  /** Eigene Abteilungen; eine Auswahl erscheint erst ab zwei. */
  departments: ShopDepartment[];
  request: EditorRequest | null;
  onDone: (message: string | null) => void;
  /** Gesetzt, wenn das Formular aus dem Lager geöffnet wird. */
  stock?: StockEditor;
}) {
  const chooseDepartment = departments.length > 1;
  // Die zuständige Abteilung ist immer sichtbar; wählbar erst ab zwei eigenen.
  const showDepartment = departments.length > 0;
  const [items, setItems] = useState<CatalogItem[] | null>(null);
  const [inventory, setInventory] = useState<InventoryOption[]>([]);
  const [draft, setDraft] = useState<Draft | null>(null);
  // Auslaufartikel (nur aus dem Lager): nicht mehr bestellen, Nachfolger.
  const [discontinued, setDiscontinued] = useState(false);
  const [successorItemId, setSuccessorItemId] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [pending, setPending] = useState(false);

  const [categories, setCategories] = useState<ShopCategory[]>([]);
  const [manageCategories, setManageCategories] = useState(false);
  const [categoriesChanged, setCategoriesChanged] = useState(false);
  const [categoryDraft, setCategoryDraft] = useState<{
    id?: string;
    name: string;
  } | null>(null);
  // Software: kein Mindest- und Zielbestand (Felder entfallen, gespeichert wird 0).
  const editorSoftware = draft
    ? isSoftwareArticle(draft.categoryIds, categories, draft.newCategory)
    : false;

  const load = useCallback(() => {
    shopApi
      .catalog(tenantId, true)
      .then(setItems)
      .catch((nextError: Error) => setError(nextError.message));
    shopApi
      .categories(tenantId)
      .then(setCategories)
      .catch(() => setCategories([]));
  }, [tenantId]);

  const saveCategoryDraft = async () => {
    if (!categoryDraft) return;
    setError("");
    try {
      await shopApi.saveCategory(tenantId, {
        ...(categoryDraft.id ? { id: categoryDraft.id } : {}),
        name: categoryDraft.name.trim(),
      });
      setCategoryDraft(null);
      setNotice("Kategorie gespeichert.");
      setCategoriesChanged(true);
      load();
    } catch (nextError) {
      setError(
        nextError instanceof Error
          ? nextError.message
          : "Die Kategorie konnte nicht gespeichert werden.",
      );
    }
  };

  const removeCategory = async (category: ShopCategory) => {
    if (!(await confirmDialog(`Kategorie «${category.name}» löschen?`))) return;
    setError("");
    try {
      await shopApi.deleteCategory(tenantId, category.id);
      setNotice("Kategorie gelöscht.");
      setCategoriesChanged(true);
      load();
    } catch (nextError) {
      setError(
        nextError instanceof Error
          ? nextError.message
          : "Die Kategorie konnte nicht gelöscht werden.",
      );
    }
  };

  useEffect(() => {
    load();
    shopApi
      .inventoryItems(tenantId)
      .then(setInventory)
      .catch(() => setInventory([]));
  }, [load, tenantId]);

  useEffect(() => {
    if (!request) return;
    load();
    setError("");
    setNotice("");
    setPhotoError("");
    if (request.kind === "new") setDraft({ ...EMPTY_DRAFT });
    if (request.kind === "edit") setDraft(draftFromItem(request.item));
    if (request.kind === "stock" && stock) {
      const info = stock.item;
      setDiscontinued(info?.discontinued === true);
      setSuccessorItemId(info?.successorItemId ?? "");
      void (async () => {
        let orderRow: CatalogItem | undefined;
        let loanRow: CatalogItem | undefined;
        if (info) {
          try {
            const rows = (await shopApi.catalog(tenantId, true)).filter(
              (entry) => entry.inventoryItemId === info.id,
            );
            orderRow = rows.find((entry) => entry.kind !== "loan");
            loanRow = rows.find((entry) => entry.kind === "loan");
          } catch {
            orderRow = undefined;
            loanRow = undefined;
          }
        }
        const shopItem = orderRow ?? loanRow;
        let stockImage: string | null = null;
        if (info?.hasPrimaryImage && !(shopItem?.images ?? []).length) {
          stockImage = await stock.api.loadImageUrl(info.id).catch(() => null);
        }
        const base = shopItem ? draftFromItem(shopItem) : { ...EMPTY_DRAFT };
        const onlyLocation =
          stock.locations.length === 1 ? (stock.locations[0]?.id ?? "") : "";
        setDraft({
          ...base,
          name: info?.name ?? base.name,
          articleNumber: info?.articleNumber ?? base.articleNumber,
          unit: info?.unit ?? "stk",
          minimumStock: String(info?.minQuantity ?? 0),
          targetStock: String(info?.targetQuantity ?? 0),
          stockQuantity: String(info?.physicalQuantity ?? 0),
          locationId: info?.locationId ?? onlyLocation,
          kind: info?.loanItem || loanRow ? "loan" : "order",
          inShop: Boolean(shopItem) || Boolean(info?.loanItem),
          offerOrder: Boolean(orderRow),
          offerLoan: Boolean(loanRow) || Boolean(info?.loanItem),
          orderRowId: orderRow?.id ?? "",
          loanRowId: loanRow?.id ?? "",
          maxLoanDays: loanRow?.maxLoanDays
            ? String(loanRow.maxLoanDays)
            : base.maxLoanDays || "14",
          departmentId: info?.departmentId ?? base.departmentId,
          images: shopItem
            ? base.images
            : stockImage
              ? [{ id: "lager", url: stockImage }]
              : [],
        });
      })();
    }
    if (request.kind === "categories") {
      setCategoriesChanged(false);
      setManageCategories(true);
    }
  }, [request, load]);

  const closeDraft = () => {
    setDraft(null);
    setError("");
    onDone(null);
  };

  const closeCategories = () => {
    setManageCategories(false);
    setCategoryDraft(null);
    setNotice("");
    onDone(categoriesChanged ? "Kategorien aktualisiert." : null);
  };

  const removeDraftItem = async () => {
    if (!draft?.id) return;
    if (
      !(await confirmDialog(
        `Artikel «${draft.name}» löschen? Bestehende Bestellungen behalten den Artikelnamen.`,
      ))
    ) {
      return;
    }
    setPending(true);
    setError("");
    try {
      await shopApi.deleteItem(tenantId, draft.id);
      setDraft(null);
      onDone("Artikel gelöscht.");
    } catch (nextError) {
      setError(
        nextError instanceof Error
          ? nextError.message
          : "Der Artikel konnte nicht gelöscht werden.",
      );
    } finally {
      setPending(false);
    }
  };

  const removeStockArticle = async () => {
    const info = stock?.item;
    if (!draft || !stock || !info) return;
    if (
      !(await confirmDialog(
        `Artikel «${info.name}» endgültig löschen? Er verschwindet auch aus dem Shop.`,
      ))
    ) {
      return;
    }
    setPending(true);
    setError("");
    try {
      const result = await stock.api.deleteItem(info.id);
      let message = "Artikel gelöscht.";
      if (result === "in_use") {
        if (
          !(await confirmDialog(
            "Der Artikel hat Bewegungen oder Reservationen und kann nicht gelöscht werden. Stattdessen archivieren? Er wird dann ausgeblendet und aus dem Shop genommen.",
          ))
        ) {
          return;
        }
        await stock.api.archiveItem(info.id);
        message = "Artikel archiviert.";
      }
      // Der Shop-Eintrag verschwindet mit dem Lagerartikel.
      if (draft.id) await shopApi.deleteItem(tenantId, draft.id);
      setDraft(null);
      onDone(message);
    } catch (nextError) {
      setError(
        nextError instanceof Error
          ? nextError.message
          : "Der Artikel konnte nicht gelöscht werden.",
      );
    } finally {
      setPending(false);
    }
  };

  const saveStockArticle = async () => {
    if (!draft || !stock) return;
    setPending(true);
    setError("");
    try {
      const isLoan = draft.offerLoan;
      const offerOrder = draft.offerOrder;
      const inShop = offerOrder || isLoan;
      const categoryIds = [...draft.categoryIds];
      const typedCategory = draft.newCategory.trim();
      if (inShop && typedCategory) {
        const created = await shopApi.saveCategory(tenantId, {
          name: typedCategory,
        });
        if (!categoryIds.includes(created.id)) categoryIds.push(created.id);
      }
      if (inShop && categoryIds.length === 0) {
        throw new Error("Bitte mindestens eine Kategorie wählen.");
      }
      const categoryName =
        categories.find((entry) => entry.id === categoryIds[0])?.name ??
        (typedCategory || undefined);
      // Ausleihartikel und Software haben keinen Mindest- und Zielbestand.
      const noStockTargets =
        isLoan || isSoftwareArticle(categoryIds, categories, draft.newCategory);
      const minimum = noStockTargets ? 0 : Number(draft.minimumStock);
      const target = noStockTargets ? 0 : Number(draft.targetStock);
      if (
        !Number.isFinite(minimum) ||
        !Number.isFinite(target) ||
        minimum < 0 ||
        target < minimum
      ) {
        throw new Error(
          "Der Zielbestand darf nicht unter dem Mindestbestand liegen.",
        );
      }
      const unit = draft.unit.trim().toLowerCase();
      const articleNumber = draft.articleNumber.trim();
      if (!unit) throw new Error("Bitte eine Einheit angeben.");
      if (!articleNumber) throw new Error("Bitte eine Artikelnummer angeben.");

      const itemId = await stock.api.saveItem(
        {
          articleNumber,
          name: draft.name.trim(),
          ...(categoryName
            ? { category: categoryName }
            : stock.item
              ? {}
              : { category: "Allgemein" }),
          unit,
          minimumStock: minimum,
          targetStock: target,
          loanItem: isLoan,
          discontinued,
          successorItemId: discontinued ? successorItemId || null : null,
          ...(chooseDepartment && draft.departmentId
            ? { departmentId: draft.departmentId }
            : {}),
        },
        stock.item?.id ?? null,
      );

      // Ausleihartikel: ein einfacher Bestand, gebucht als Lagerbewegung.
      if (isLoan) {
        const wanted = Math.floor(Number(draft.stockQuantity));
        if (!Number.isFinite(wanted) || wanted < 0) {
          throw new Error("Bitte einen Bestand von 0 oder mehr angeben.");
        }
        const currentLocationId = stock.item?.locationId ?? "";
        const currentQuantity = stock.item?.physicalQuantity ?? 0;
        // Anderer Lagerort gewählt: erst den bisherigen Bestand umlagern.
        if (
          currentLocationId &&
          draft.locationId &&
          draft.locationId !== currentLocationId &&
          currentQuantity > 0
        ) {
          await stock.api.moveStock({
            itemId,
            fromLocationId: currentLocationId,
            toLocationId: draft.locationId,
            quantity: currentQuantity,
          });
        }
        const delta = wanted - (stock.item?.physicalQuantity ?? 0);
        if (delta !== 0) {
          const locationId =
            draft.locationId ||
            (stock.locations.length === 1 ? stock.locations[0]!.id : "");
          if (!locationId) {
            throw new Error(
              "Bitte einen Lagerort für den Bestand wählen (Lagerorte lassen sich im Lager anlegen).",
            );
          }
          await stock.api.postStock({ itemId, locationId, delta });
        }
      }

      let imageProblem = "";
      try {
        const rowValues = (kind: "order" | "loan", id: string) => ({
          id: id || undefined,
          name: draft.name.trim(),
          description: draft.description.trim() || null,
          specifications: Object.fromEntries(
            SPEC_FIELDS.flatMap(({ key }) => {
              const value = (draft.specifications[key] ?? "").trim();
              return value ? [[key, value]] : [];
            }),
          ),
          categoryIds,
          articleNumber,
          supplierUrl: draft.supplierUrl.trim() || null,
          kind,
          requiresApproval: draft.requiresApproval,
          maxQuantity: draft.maxQuantity,
          maxLoanDays:
            kind === "loan" && draft.maxLoanDays
              ? Number(draft.maxLoanDays)
              : null,
          inventoryItemId: itemId,
          createInventoryItem: false,
          loanQuantity: null,
          optionItemIds: draft.optionItemIds,
          active: draft.active,
          visibleCadreLevels: draft.visibleCadreLevels,
          sortOrder: draft.sortOrder,
          ...(chooseDepartment && draft.departmentId
            ? { departmentId: draft.departmentId }
            : {}),
        });
        // Je Art ein Shop-Artikel: Bestellen und/oder Ausleihen.
        const savedIds: string[] = [];
        if (offerOrder) {
          const saved = await shopApi.saveItem(
            tenantId,
            rowValues("order", draft.orderRowId),
          );
          savedIds.push(saved.id);
        }
        if (isLoan) {
          const saved = await shopApi.saveItem(
            tenantId,
            rowValues("loan", draft.loanRowId),
          );
          savedIds.push(saved.id);
        }
        if (!offerOrder && draft.orderRowId) {
          await shopApi.deleteItem(tenantId, draft.orderRowId);
        }
        if (!isLoan && draft.loanRowId) {
          await shopApi.deleteItem(tenantId, draft.loanRowId);
        }
        // Fotos gehören zu dem Shop-Artikel, der sie bisher trug; sonst zum
        // ersten gespeicherten. Der andere nutzt das Lagerbild.
        const imageRowId = savedIds.includes(draft.id ?? "")
          ? (draft.id as string)
          : savedIds[0];
        if (imageRowId) {
          for (const imageId of draft.removedImageIds.filter(
            (id) => id !== "lager",
          )) {
            await shopApi.removeImage(tenantId, imageRowId, imageId);
          }
          for (const file of draft.newFiles) {
            await shopApi.addImage(tenantId, imageRowId, {
              data: await fileToBase64(file),
              contentType: file.type,
            });
          }
        }
      } catch (nextError) {
        imageProblem =
          nextError instanceof Error
            ? nextError.message
            : "Fehler beim Shop/Bild.";
      }
      // Lagerbild getrennt, damit ein Shop-Fehler es nicht verhindert.
      try {
        // Lagerbild: das erste neue Foto (Titelbild) ersetzt das bisherige.
        const firstNew = draft.newFiles[0];
        if (
          firstNew &&
          (!inShop || draft.images.length === 0 || !stock.item?.hasPrimaryImage)
        ) {
          await stock.api.uploadImage(itemId, firstNew);
        } else if (draft.removedImageIds.includes("lager")) {
          await stock.api.deleteImage(itemId);
        }
      } catch (nextError) {
        imageProblem = [
          imageProblem,
          nextError instanceof Error
            ? nextError.message
            : "Das Lagerbild konnte nicht gespeichert werden.",
        ]
          .filter(Boolean)
          .join(" ");
      }
      setDraft(null);
      onDone(
        imageProblem
          ? `Der Artikel wurde gespeichert, aber nicht alles übernommen: ${imageProblem}`
          : stock.item
            ? "Artikel gespeichert."
            : "Artikel erfasst.",
      );
    } catch (nextError) {
      setError(
        nextError instanceof Error
          ? nextError.message
          : "Speichern fehlgeschlagen.",
      );
    } finally {
      setPending(false);
    }
  };

  const save = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!draft) return;
    if (stock) {
      await saveStockArticle();
      return;
    }
    setPending(true);
    setError("");
    try {
      const categoryIds = [...draft.categoryIds];
      if (draft.newCategory.trim()) {
        const created = await shopApi.saveCategory(tenantId, {
          name: draft.newCategory.trim(),
        });
        if (!categoryIds.includes(created.id)) categoryIds.push(created.id);
      }
      if (categoryIds.length === 0) {
        throw new Error("Bitte mindestens eine Kategorie wählen.");
      }
      const saved = await shopApi.saveItem(tenantId, {
        id: draft.id,
        name: draft.name.trim(),
        description: draft.description.trim() || null,
        specifications: Object.fromEntries(
          SPEC_FIELDS.flatMap(({ key }) => {
            const value = (draft.specifications[key] ?? "").trim();
            return value ? [[key, value]] : [];
          }),
        ),
        categoryIds,
        articleNumber: draft.articleNumber.trim() || null,
        supplierUrl: draft.supplierUrl.trim() || null,
        kind: draft.kind,
        requiresApproval: draft.requiresApproval,
        maxQuantity: draft.maxQuantity,
        maxLoanDays:
          draft.kind === "loan" && draft.maxLoanDays
            ? Number(draft.maxLoanDays)
            : null,
        // Ausleihartikel haben keinen Lagerartikel, sondern eine eigene Anzahl.
        inventoryItemId:
          draft.kind === "loan" || draft.inventoryItemId === NEW_STOCK_ITEM
            ? null
            : draft.inventoryItemId || null,
        createInventoryItem:
          draft.kind !== "loan" && draft.inventoryItemId === NEW_STOCK_ITEM,
        loanQuantity: draft.kind === "loan" ? Number(draft.loanQuantity) : null,
        optionItemIds: draft.optionItemIds,
        active: draft.active,
        visibleCadreLevels: draft.visibleCadreLevels,
        sortOrder: draft.sortOrder,
        // Ohne Auswahl bestimmt der Server die Abteilung (die einzige eigene
        // bzw. bei bestehenden Artikeln die bisherige).
        ...(chooseDepartment && draft.departmentId
          ? { departmentId: draft.departmentId }
          : {}),
      });
      for (const imageId of draft.removedImageIds) {
        await shopApi.removeImage(tenantId, saved.id, imageId);
      }
      for (const file of draft.newFiles) {
        await shopApi.addImage(tenantId, saved.id, {
          data: await fileToBase64(file),
          contentType: file.type,
        });
      }
      setDraft(null);
      onDone(draft.id ? "Artikel gespeichert." : "Artikel ist jetzt im Shop.");
    } catch (nextError) {
      setError(
        nextError instanceof Error
          ? nextError.message
          : "Speichern fehlgeschlagen.",
      );
    } finally {
      setPending(false);
    }
  };

  const newFiles = draft?.newFiles;
  const newFilePreviews = useMemo(
    () => (newFiles ?? []).map((file) => URL.createObjectURL(file)),
    [newFiles],
  );
  useEffect(
    () => () => {
      for (const url of newFilePreviews) URL.revokeObjectURL(url);
    },
    [newFilePreviews],
  );
  const imageCount = draft ? draft.images.length + draft.newFiles.length : 0;
  // Nur im Lager (nicht im Shop): ein Bild; im Shop bis zu MAX_IMAGES.
  const maxImages = stock && draft && !draft.inShop ? 1 : MAX_IMAGES;
  // Shop-Felder (Beschreibung, Optionen, Freigabe …) nur, wenn im Shop.
  const shopFields = !stock || Boolean(draft?.inShop);

  const [photoError, setPhotoError] = useState("");
  const [preparingPhotos, setPreparingPhotos] = useState(false);
  const [dragActive, setDragActive] = useState(false);

  const addFiles = async (files: File[]) => {
    if (!draft || files.length === 0) return;
    const free = maxImages - imageCount;
    if (free <= 0) {
      setPhotoError(
        maxImages === 1
          ? tn(
              "Ohne Shop ist ein Bild möglich. Entferne zuerst das bisherige.",
              "Ohne Shop ist ein Bild möglich. Entfernen Sie zuerst das bisherige.",
            )
          : `Pro Artikel sind höchstens ${MAX_IMAGES} Fotos möglich.`,
      );
      return;
    }
    setPhotoError("");
    setPreparingPhotos(true);
    const prepared: File[] = [];
    const problems: string[] = [];
    for (const file of files.slice(0, free)) {
      try {
        prepared.push(await prepareImage(file));
      } catch (nextError) {
        problems.push(
          nextError instanceof Error
            ? nextError.message
            : "Ein Foto konnte nicht verarbeitet werden.",
        );
      }
    }
    if (files.length > free) {
      problems.push(
        `Pro Artikel sind höchstens ${maxImages} Fotos möglich – ${files.length - free} wurden nicht übernommen.`,
      );
    }
    setPhotoError(problems.join(" "));
    setPreparingPhotos(false);
    setDraft((current) =>
      current
        ? {
            ...current,
            newFiles: [...current.newFiles, ...prepared].slice(
              0,
              maxImages - current.images.length,
            ),
          }
        : current,
    );
  };

  const [importUrl, setImportUrl] = useState("");
  const [importing, setImporting] = useState(false);
  const [importNote, setImportNote] = useState("");

  const importFromUrl = async () => {
    setImporting(true);
    setImportNote("");
    try {
      const product = await shopApi.importProduct(tenantId, importUrl.trim());
      const categoryMatch = categories.find(
        (entry) =>
          entry.name.toLowerCase() === product.category.trim().toLowerCase(),
      );
      setDraft((current) => {
        if (!current) return current;
        const specifications = { ...current.specifications };
        for (const [key, value] of Object.entries(product.specifications)) {
          if (value && !specifications[key]?.trim())
            specifications[key] = value;
        }
        return {
          ...current,
          name: current.name.trim() ? current.name : product.name,
          description: current.description.trim()
            ? current.description
            : product.description,
          articleNumber: current.articleNumber.trim()
            ? current.articleNumber
            : product.articleNumber,
          supplierUrl: product.supplierUrl,
          categoryIds:
            current.categoryIds.length === 0 && categoryMatch
              ? [categoryMatch.id]
              : current.categoryIds,
          newCategory:
            current.categoryIds.length === 0 &&
            !categoryMatch &&
            !current.newCategory.trim()
              ? product.category
              : current.newCategory,
          specifications,
        };
      });
      const files: File[] = [];
      for (const [index, image] of product.images.entries()) {
        try {
          const bytes = Uint8Array.from(atob(image.base64), (char) =>
            char.charCodeAt(0),
          );
          const extension = image.type.split("/")[1] ?? "jpg";
          files.push(
            new File([bytes], `brack-${index + 1}.${extension}`, {
              type: image.type,
            }),
          );
        } catch {
          // Einzelne Bilder sind optional
        }
      }
      if (files.length > 0) await addFiles(files);
      setImportNote(
        `Übernommen${product.price ? ` (Preis bei Brack: ${product.price})` : ""}. ${(product.notes ?? []).join(" ")} ${tn(
          "Bitte prüfen und ergänzen: Genehmigung, Maximalmenge und Kategorie bleiben deine Entscheidung.",
          "Bitte prüfen und ergänzen: Genehmigung, Maximalmenge und Kategorie bleiben Ihre Entscheidung.",
        )}`,
      );
    } catch (nextError) {
      setImportNote(
        nextError instanceof Error
          ? nextError.message
          : "Der Import hat nicht funktioniert.",
      );
    } finally {
      setImporting(false);
    }
  };

  const fromInventory =
    (option: InventoryOption | undefined) =>
    (current: Draft | null): Draft | null =>
      !current
        ? current
        : option
          ? {
              ...current,
              inventoryItemId: option.id,
              name: current.name || option.name,
              kind:
                option.trackingMode === "serial" && !current.id
                  ? "loan"
                  : current.kind,
            }
          : { ...current, inventoryItemId: "" };

  return (
    <>
      {manageCategories ? (
        <div
          className="contracts__dialog-backdrop"
          onClick={closeCategories}
          role="presentation"
        >
          <section
            aria-labelledby="shop-categories-title"
            aria-modal="true"
            className="contracts__editor-dialog shop__categories shop__categories-dialog"
            onClick={(event) => event.stopPropagation()}
            role="dialog"
          >
            <header className="panel-heading">
              <div>
                <p className="eyebrow">Shop</p>
                <h2 id="shop-categories-title">Kategorien verwalten</h2>
              </div>
              <button
                aria-label="Schliessen"
                className="icon-button"
                onClick={closeCategories}
                type="button"
              >
                <X size={18} />
              </button>
            </header>
            <div className="shop__categories-head">
              <button
                className="secondary-button"
                onClick={() => setCategoryDraft({ name: "" })}
                type="button"
              >
                <Plus aria-hidden="true" size={16} /> Kategorie hinzufügen
              </button>
            </div>
            {notice ? (
              <p className="form-success" role="status">
                {notice}
              </p>
            ) : null}
            {error ? (
              <p className="form-error" role="alert">
                {error}
              </p>
            ) : null}
            {categoryDraft ? (
              <form
                className="shop__category-form"
                onSubmit={(event) => {
                  event.preventDefault();
                  void saveCategoryDraft();
                }}
              >
                <input
                  aria-label="Name der Kategorie"
                  autoFocus
                  maxLength={80}
                  minLength={2}
                  onChange={(event) =>
                    setCategoryDraft({
                      ...categoryDraft,
                      name: event.target.value,
                    })
                  }
                  placeholder="Name der Kategorie"
                  required
                  value={categoryDraft.name}
                />
                <button className="primary-button" type="submit">
                  Speichern
                </button>
                <button
                  className="secondary-button"
                  onClick={() => setCategoryDraft(null)}
                  type="button"
                >
                  Abbrechen
                </button>
              </form>
            ) : null}
            {categories.length === 0 ? (
              <p className="shop__muted">Noch keine Kategorien.</p>
            ) : (
              <ul className="shop__category-list">
                {categories.map((category) => (
                  <li key={category.id}>
                    <span>{category.name}</span>
                    <span className="shop__muted">
                      {category.itemCount === 1
                        ? "1 Artikel"
                        : `${category.itemCount} Artikel`}
                    </span>
                    <button
                      aria-label={`Kategorie ${category.name} umbenennen`}
                      className="icon-button"
                      onClick={() =>
                        setCategoryDraft({
                          id: category.id,
                          name: category.name,
                        })
                      }
                      type="button"
                    >
                      <Pencil size={15} />
                    </button>
                    <button
                      aria-label={`Kategorie ${category.name} löschen`}
                      className="icon-button"
                      disabled={category.itemCount > 0}
                      onClick={() => void removeCategory(category)}
                      title={
                        category.itemCount > 0
                          ? "Nur leere Kategorien können gelöscht werden."
                          : undefined
                      }
                      type="button"
                    >
                      <Trash2 size={15} />
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </div>
      ) : null}
      {draft ? (
        <div
          className="contracts__dialog-backdrop"
          role="presentation"
          onClick={closeDraft}
        >
          <form
            aria-labelledby="shop-item-title"
            aria-modal="true"
            className="contracts__editor-dialog shop__dialog shop__dialog--wide"
            onClick={(event) => event.stopPropagation()}
            // A photo dropped next to the drop zone must not open in the tab.
            onDragOver={(event) => event.preventDefault()}
            onDrop={(event) => event.preventDefault()}
            onSubmit={(event) => void save(event)}
            role="dialog"
          >
            <header className="panel-heading">
              <div>
                <p className="eyebrow">{stock ? "Lager" : "Shop"}</p>
                <h2 id="shop-item-title">
                  {(stock ? stock.item : draft.id)
                    ? "Artikel bearbeiten"
                    : stock
                      ? "Artikel erfassen"
                      : "Artikel hinzufügen"}
                </h2>
              </div>
              <button
                aria-label="Schliessen"
                className="icon-button"
                onClick={closeDraft}
                type="button"
              >
                <X size={18} />
              </button>
            </header>
            <div className="article-editor">
              <aside className="article-editor__side">
                <ArticlePreview
                  articleNumber={draft.articleNumber}
                  category={
                    categories.find(
                      (entry) => entry.id === draft.categoryIds[0],
                    )?.name ?? draft.newCategory.trim()
                  }
                  coverUrl={
                    draft.images[0]?.url ??
                    newFilePreviews[0] ??
                    draft.fallbackImageUrl
                  }
                  inShop={!stock || draft.inShop}
                  loan={draft.kind === "loan"}
                  name={draft.name}
                  order={stock ? draft.offerOrder : undefined}
                  stockLine={
                    stock
                      ? draft.kind === "loan"
                        ? `Bestand ${draft.stockQuantity || 0} ${draft.unit}`
                        : editorSoftware
                          ? "Ohne Mindest- und Zielbestand"
                          : `Mindestbestand ${draft.minimumStock || 0} · Ziel ${draft.targetStock || 0}`
                      : draft.kind === "loan" && draft.loanQuantity
                        ? `${draft.loanQuantity} zum Ausleihen`
                        : ""
                  }
                />
                {stock ? (
                  <>
                    <SwitchField
                      checked={draft.offerOrder}
                      hint={
                        draft.offerOrder
                          ? "Mitarbeitende können den Artikel im Shop bestellen. Die Felder unten sind dieselben wie beim Artikel im Shop."
                          : draft.orderRowId
                            ? "Beim Speichern wird der Artikel nicht mehr zum Bestellen angeboten."
                            : "Der Artikel kann nicht bestellt werden."
                      }
                      label="Zum Bestellen anbieten"
                      onChange={(offerOrder) =>
                        setDraft({
                          ...draft,
                          offerOrder,
                          inShop: offerOrder || draft.offerLoan,
                        })
                      }
                    />
                    <SwitchField
                      checked={draft.offerLoan}
                      hint={
                        draft.offerLoan
                          ? "Mitarbeitende können den Artikel im Shop ausleihen und geben ihn zurück. Es gibt keinen Mindest- und Zielbestand, nur einen Bestand."
                          : draft.loanRowId
                            ? "Beim Speichern wird der Artikel nicht mehr zum Ausleihen angeboten."
                            : "Der Artikel kann nicht ausgeliehen werden."
                      }
                      label="Zum Ausleihen anbieten"
                      onChange={(offerLoan) =>
                        setDraft({
                          ...draft,
                          offerLoan,
                          kind: offerLoan ? "loan" : "order",
                          inShop: draft.offerOrder || offerLoan,
                        })
                      }
                    />
                  </>
                ) : (
                  <SwitchField
                    checked={draft.kind === "loan"}
                    hint={
                      draft.kind === "loan"
                        ? "Wird ausgeliehen und zurückgegeben. Es gibt keinen Mindest- und Zielbestand, nur einen Bestand."
                        : "Wird bestellt und bleibt bei der Person."
                    }
                    label="Ausleihartikel"
                    onChange={(loan) =>
                      setDraft({ ...draft, kind: loan ? "loan" : "order" })
                    }
                  />
                )}
              </aside>
              <div className="article-editor__main">
                <section className="article-editor__card">
                  <h3>Artikel</h3>
                  <div className="shop__image-field">
                    <span className="shop__image-label">
                      Fotos ({imageCount}/{maxImages})
                    </span>
                    {imageCount < maxImages ? (
                      <label
                        className={`shop__dropzone${dragActive ? " shop__dropzone--active" : ""}`}
                        onDragEnter={(event) => {
                          event.preventDefault();
                          setDragActive(true);
                        }}
                        onDragLeave={(event) => {
                          if (
                            !event.currentTarget.contains(
                              event.relatedTarget as Node | null,
                            )
                          ) {
                            setDragActive(false);
                          }
                        }}
                        onDragOver={(event) => {
                          event.preventDefault();
                          event.dataTransfer.dropEffect = "copy";
                        }}
                        onDrop={(event) => {
                          event.preventDefault();
                          setDragActive(false);
                          void addFiles(Array.from(event.dataTransfer.files));
                        }}
                      >
                        <ImagePlus aria-hidden="true" size={26} />
                        <strong>
                          {preparingPhotos
                            ? "Fotos werden vorbereitet …"
                            : "Fotos hierher ziehen"}
                        </strong>
                        <span>
                          oder <u>vom Computer auswählen</u>
                        </span>
                        <input
                          accept="image/*"
                          disabled={preparingPhotos}
                          multiple
                          onChange={(event) => {
                            const files = Array.from(event.target.files ?? []);
                            event.target.value = "";
                            void addFiles(files);
                          }}
                          type="file"
                        />
                      </label>
                    ) : null}
                    {photoError ? (
                      <p className="form-error" role="alert">
                        {photoError}
                      </p>
                    ) : null}
                    {imageCount > 0 ? (
                      <div className="shop__image-gallery">
                        {draft.images.map((image, index) => (
                          <div className="shop__image-thumb" key={image.id}>
                            <img alt={`Foto ${index + 1}`} src={image.url} />
                            {index === 0 ? (
                              <span className="shop__image-cover">
                                Titelbild
                              </span>
                            ) : null}
                            <button
                              aria-label={`Foto ${index + 1} entfernen`}
                              className="shop__image-remove"
                              onClick={() =>
                                setDraft({
                                  ...draft,
                                  images: draft.images.filter(
                                    (candidate) => candidate.id !== image.id,
                                  ),
                                  removedImageIds: [
                                    ...draft.removedImageIds,
                                    image.id,
                                  ],
                                })
                              }
                              type="button"
                            >
                              <X size={14} />
                            </button>
                          </div>
                        ))}
                        {draft.newFiles.map((file, index) => (
                          <div
                            className="shop__image-thumb shop__image-thumb--new"
                            key={`${file.name}-${index}`}
                          >
                            <img
                              alt={`Neues Foto ${index + 1}`}
                              src={newFilePreviews[index]}
                            />
                            {draft.images.length === 0 && index === 0 ? (
                              <span className="shop__image-cover">
                                Titelbild
                              </span>
                            ) : null}
                            <button
                              aria-label={`Neues Foto ${index + 1} entfernen`}
                              className="shop__image-remove"
                              onClick={() =>
                                setDraft({
                                  ...draft,
                                  newFiles: draft.newFiles.filter(
                                    (_, fileIndex) => fileIndex !== index,
                                  ),
                                })
                              }
                              type="button"
                            >
                              <X size={14} />
                            </button>
                          </div>
                        ))}
                      </div>
                    ) : null}
                    <span className="shop__muted">
                      Bis zu {maxImages} {maxImages === 1 ? "Foto" : "Fotos"}.
                      Grosse Fotos werden automatisch verkleinert. Das erste
                      Foto ist das Titelbild; neue Fotos werden beim Speichern
                      hochgeladen.
                      {imageCount === 0 && draft.fallbackImageUrl
                        ? " Ohne eigene Fotos wird das Bild des Lagerartikels gezeigt."
                        : ""}
                    </span>
                  </div>
                  <div className="article-editor__import">
                    <label>
                      Von Brack importieren (optional)
                      <input
                        disabled={importing}
                        onChange={(event) => setImportUrl(event.target.value)}
                        placeholder="https://www.brack.ch/…"
                        type="url"
                        value={importUrl}
                      />
                    </label>
                    <button
                      className="button button--secondary"
                      disabled={importing || !importUrl.trim()}
                      onClick={() => void importFromUrl()}
                      type="button"
                    >
                      {importing ? "Wird gelesen …" : "Daten übernehmen"}
                    </button>
                    {importNote ? (
                      <p className="shop__muted" role="status">
                        {importNote}
                      </p>
                    ) : null}
                  </div>
                  <div className="article-editor__grid2">
                    <label>
                      {stock ? "Bezeichnung" : "Name im Shop"}
                      <input
                        maxLength={160}
                        minLength={2}
                        onChange={(event) =>
                          setDraft({ ...draft, name: event.target.value })
                        }
                        required
                        value={draft.name}
                      />
                    </label>
                    <label>
                      Artikelnummer (intern)
                      <input
                        maxLength={80}
                        required={Boolean(stock)}
                        onChange={(event) =>
                          setDraft({
                            ...draft,
                            articleNumber: event.target.value,
                          })
                        }
                        placeholder="z. B. LOG-MX-VERT"
                        value={draft.articleNumber}
                      />
                    </label>
                  </div>
                  <fieldset className="shop__options-editor">
                    <legend>
                      Kategorien
                      {draft.categoryIds.length > 0
                        ? ` · ${draft.categoryIds.length} gewählt`
                        : ""}
                    </legend>
                    <FormChips
                      label="Kategorien"
                      multiple
                      onChange={(categoryIds) =>
                        setDraft({ ...draft, categoryIds })
                      }
                      options={categories.map((entry) => ({
                        label: entry.name,
                        value: entry.id,
                      }))}
                      value={draft.categoryIds}
                    />
                    <label className="shop__stacked-label">
                      Neue Kategorie hinzufügen (optional)
                      <input
                        maxLength={80}
                        minLength={2}
                        onChange={(event) =>
                          setDraft({
                            ...draft,
                            newCategory: event.target.value,
                          })
                        }
                        placeholder="z. B. Kabel & Adapter"
                        value={draft.newCategory}
                      />
                    </label>
                    <p className="shop__options-hint">
                      Die erste gewählte Kategorie ist die Hauptkategorie.
                    </p>
                  </fieldset>
                  {showDepartment ? (
                    <label>
                      Zuständige Abteilung
                      <select
                        disabled={!chooseDepartment}
                        onChange={(event) =>
                          setDraft({
                            ...draft,
                            departmentId: event.target.value,
                          })
                        }
                        required={
                          chooseDepartment && !(stock ? stock.item : draft.id)
                        }
                        value={
                          chooseDepartment
                            ? draft.departmentId
                            : draft.departmentId || (departments[0]?.id ?? "")
                        }
                      >
                        {chooseDepartment &&
                        !(stock ? stock.item : draft.id) ? (
                          <option value="">Bitte wählen</option>
                        ) : draft.departmentId === "" && chooseDepartment ? (
                          <option value="">Alle Abteilungen</option>
                        ) : null}
                        {draft.departmentId &&
                        !departments.some(
                          (department) => department.id === draft.departmentId,
                        ) ? (
                          <option value={draft.departmentId}>
                            Andere Abteilung
                          </option>
                        ) : null}
                        {departments.map((department) => (
                          <option key={department.id} value={department.id}>
                            {department.name}
                          </option>
                        ))}
                      </select>
                      <small className="shop__options-hint">
                        Bestellungen dieses Artikels melden sich nur bei den
                        Agenten dieser Abteilung.
                        {chooseDepartment
                          ? ""
                          : tn(
                              " Zur Auswahl stehen deine eigenen Abteilungen.",
                              " Zur Auswahl stehen Ihre eigenen Abteilungen.",
                            )}
                      </small>
                    </label>
                  ) : null}
                </section>
                {stock ? (
                  <fieldset className="shop__options-editor shop__stock-fields article-editor__card">
                    <legend>Lager</legend>
                    <div className="shop__row shop__row--grid">
                      <label>
                        Einheit
                        <input
                          maxLength={32}
                          onChange={(event) =>
                            setDraft({ ...draft, unit: event.target.value })
                          }
                          placeholder="stk"
                          required
                          value={draft.unit}
                        />
                      </label>
                      {draft.kind === "loan" ? (
                        <label>
                          Bestand
                          <input
                            disabled={
                              Boolean(stock.item) &&
                              stock.item!.physicalQuantity > 0 &&
                              !stock.item!.locationId
                            }
                            min={0}
                            onChange={(event) =>
                              setDraft({
                                ...draft,
                                stockQuantity: event.target.value,
                              })
                            }
                            required
                            step={1}
                            type="number"
                            value={draft.stockQuantity}
                          />
                        </label>
                      ) : editorSoftware ? (
                        <p
                          className="shop__options-hint"
                          style={{ gridColumn: "1 / -1" }}
                        >
                          Für Software gibt es keinen Mindest- und Zielbestand.
                        </p>
                      ) : (
                        <>
                          <label>
                            Mindestbestand
                            <input
                              min={0}
                              onChange={(event) =>
                                setDraft({
                                  ...draft,
                                  minimumStock: event.target.value,
                                })
                              }
                              required
                              step="0.001"
                              type="number"
                              value={draft.minimumStock}
                            />
                          </label>
                          <label>
                            Zielbestand
                            <input
                              min={0}
                              onChange={(event) =>
                                setDraft({
                                  ...draft,
                                  targetStock: event.target.value,
                                })
                              }
                              required
                              step="0.001"
                              type="number"
                              value={draft.targetStock}
                            />
                          </label>
                        </>
                      )}
                      {draft.kind === "loan" && stock.locations.length > 0 ? (
                        <label>
                          Lagerort
                          <select
                            onChange={(event) =>
                              setDraft({
                                ...draft,
                                locationId: event.target.value,
                              })
                            }
                            value={draft.locationId}
                          >
                            <option value="">Bitte wählen</option>
                            {stock.locations.map((location) => (
                              <option key={location.id} value={location.id}>
                                {location.name}
                              </option>
                            ))}
                          </select>
                        </label>
                      ) : null}
                    </div>
                    {draft.kind === "loan" &&
                    stock.item &&
                    stock.item.physicalQuantity > 0 &&
                    !stock.item.locationId ? (
                      <p className="shop__muted">
                        {tn(
                          "Der Bestand liegt an mehreren Lagerorten. Ändere ihn unter «Bewegungen».",
                          "Der Bestand liegt an mehreren Lagerorten. Ändern Sie ihn unter «Bewegungen».",
                        )}
                      </p>
                    ) : null}
                    {draft.kind === "loan" && stock.locations.length === 0 ? (
                      <p className="shop__muted">
                        Für einen Bestand braucht es zuerst einen Lagerort
                        (unter «Lagerorte»).
                      </p>
                    ) : null}
                    <SwitchField
                      checked={discontinued}
                      hint="Auslaufartikel: kein Hinweis bei tiefem Bestand und keine Nachbestellung mehr. Der Restbestand bleibt buchbar."
                      label="Nicht mehr bestellen"
                      onChange={(checked) => {
                        setDiscontinued(checked);
                        if (!checked) setSuccessorItemId("");
                      }}
                    />
                    {discontinued ? (
                      <label className="shop__successor">
                        Nachfolgeartikel
                        <select
                          onChange={(event) =>
                            setSuccessorItemId(event.target.value)
                          }
                          value={successorItemId}
                        >
                          <option value="">Kein Nachfolgeartikel</option>
                          {stock.successorOptions
                            .filter((option) => option.id !== stock.item?.id)
                            .map((option) => (
                              <option key={option.id} value={option.id}>
                                {option.label}
                              </option>
                            ))}
                        </select>
                      </label>
                    ) : null}
                  </fieldset>
                ) : null}
                {shopFields ? (
                  <section className="article-editor__card">
                    <h3>Im Shop</h3>
                    {shopFields ? (
                      <label>
                        Beschreibung
                        <textarea
                          maxLength={2000}
                          onChange={(event) =>
                            setDraft({
                              ...draft,
                              description: event.target.value,
                            })
                          }
                          rows={3}
                          value={draft.description}
                        />
                      </label>
                    ) : null}
                    <div className="shop__row shop__row--grid">
                      {shopFields ? (
                        <label>
                          Höchstmenge pro Bestellung
                          <input
                            max={100}
                            min={1}
                            onChange={(event) =>
                              setDraft({
                                ...draft,
                                maxQuantity: Number(event.target.value) || 1,
                              })
                            }
                            type="number"
                            value={draft.maxQuantity}
                          />
                        </label>
                      ) : null}
                      {draft.kind === "loan" && !stock ? (
                        <label>
                          Anzahl zum Ausleihen
                          <input
                            max={10000}
                            min={0}
                            onChange={(event) =>
                              setDraft({
                                ...draft,
                                loanQuantity: event.target.value,
                              })
                            }
                            placeholder="z. B. 5"
                            required
                            type="number"
                            value={draft.loanQuantity}
                          />
                        </label>
                      ) : null}
                      {draft.kind === "loan" && shopFields ? (
                        <label>
                          Max. Ausleihdauer (Tage)
                          <input
                            max={365}
                            min={1}
                            onChange={(event) =>
                              setDraft({
                                ...draft,
                                maxLoanDays: event.target.value,
                              })
                            }
                            type="number"
                            value={draft.maxLoanDays}
                          />
                        </label>
                      ) : null}
                    </div>
                    {draft.kind !== "loan" && !stock ? (
                      <label>
                        Lagerartikel (optional)
                        <select
                          onChange={(event) =>
                            setDraft(
                              fromInventory(
                                inventory.find(
                                  (option) => option.id === event.target.value,
                                ),
                              ),
                            )
                          }
                          value={draft.inventoryItemId}
                        >
                          <option value="">
                            Kein Lagerartikel – wird beschafft
                          </option>
                          <option value={NEW_STOCK_ITEM}>
                            + Neu im Lager anlegen (gleicher Name und
                            Artikelnummer)
                          </option>
                          {inventory.map((option) => (
                            <option key={option.id} value={option.id}>
                              {option.name} ({option.articleNumber})
                              {option.trackingMode === "serial"
                                ? " · Seriennummern"
                                : ""}
                            </option>
                          ))}
                        </select>
                      </label>
                    ) : null}
                    <>
                      <label className="shop__check">
                        <input
                          checked={draft.requiresApproval}
                          onChange={(event) =>
                            setDraft({
                              ...draft,
                              requiresApproval: event.target.checked,
                            })
                          }
                          type="checkbox"
                        />
                        Braucht die Freigabe der vorgesetzten Person
                      </label>
                      <SwitchField
                        checked={draft.active}
                        hint="Ausgeschaltet ist der Artikel im Shop versteckt, aber nicht gelöscht."
                        label="Im Shop sichtbar"
                        onChange={(active) => setDraft({ ...draft, active })}
                      />
                    </>
                  </section>
                ) : null}
                {shopFields ? (
                  <details className="article-editor__card article-editor__more">
                    <summary>
                      Weitere Angaben: Optionen, technische Angaben,
                      Lieferanten-Link, Sichtbarkeit
                    </summary>
                    {shopFields ? (
                      <OptionsEditor
                        candidates={(items ?? []).filter(
                          (other) => other.id !== draft.id,
                        )}
                        onChange={(optionItemIds) =>
                          setDraft({ ...draft, optionItemIds })
                        }
                        selected={draft.optionItemIds}
                      />
                    ) : null}
                    {shopFields ? (
                      <fieldset className="shop__options-editor shop__specs-editor">
                        <legend>Technische Angaben (optional)</legend>
                        <p className="shop__options-hint">
                          Erscheinen im Shop unter «Technische Angaben». Eine
                          Zeile pro Punkt ist am übersichtlichsten.
                        </p>
                        {SPEC_FIELDS.map(({ key, label }) => (
                          <label key={key}>
                            {label}
                            <textarea
                              maxLength={2000}
                              onChange={(event) =>
                                setDraft({
                                  ...draft,
                                  specifications: {
                                    ...draft.specifications,
                                    [key]: event.target.value,
                                  },
                                })
                              }
                              rows={2}
                              value={draft.specifications[key] ?? ""}
                            />
                          </label>
                        ))}
                      </fieldset>
                    ) : null}
                    <div className="shop__row">
                      {shopFields ? (
                        <label>
                          Link zum Lieferanten (intern)
                          <input
                            maxLength={1000}
                            onChange={(event) =>
                              setDraft({
                                ...draft,
                                supplierUrl: event.target.value,
                              })
                            }
                            placeholder="https://…"
                            type="url"
                            value={draft.supplierUrl}
                          />
                        </label>
                      ) : null}
                    </div>
                    <p className="shop__muted shop__internal-hint">
                      Artikelnummer und Lieferanten-Link sehen nur Agenten – im
                      Shop und in Bestellungen von Mitarbeitenden werden sie
                      nicht angezeigt.
                    </p>
                    <fieldset className="shop__cadre-visibility">
                      <legend>Sichtbar für</legend>
                      <label className="shop__check">
                        <input
                          checked={draft.visibleCadreLevels.length === 0}
                          onChange={() =>
                            setDraft({ ...draft, visibleCadreLevels: [] })
                          }
                          type="checkbox"
                        />
                        Alle Mitarbeitenden
                      </label>
                      {[1, 2, 3].map((level) => (
                        <label className="shop__check" key={level}>
                          <input
                            checked={draft.visibleCadreLevels.includes(level)}
                            onChange={(event) =>
                              setDraft({
                                ...draft,
                                visibleCadreLevels: event.target.checked
                                  ? [...draft.visibleCadreLevels, level].sort(
                                      (a, b) => a - b,
                                    )
                                  : draft.visibleCadreLevels.filter(
                                      (entry) => entry !== level,
                                    ),
                              })
                            }
                            type="checkbox"
                          />
                          Kaderstufe {level}
                        </label>
                      ))}
                      <small>
                        Ohne Auswahl sehen alle den Artikel. Mit Auswahl sehen
                        und bestellen ihn nur Personen genau dieser Kaderstufen;
                        Agenten sehen immer alle Artikel.
                      </small>
                    </fieldset>
                  </details>
                ) : null}
              </div>
            </div>
            {error ? (
              <p className="form-error" role="alert">
                {error}
              </p>
            ) : null}
            <div className="form-actions">
              {stock?.item ? (
                <button
                  className="secondary-button shop__delete-item"
                  disabled={pending}
                  onClick={() => void removeStockArticle()}
                  type="button"
                >
                  <Trash2 aria-hidden="true" size={15} /> Löschen
                </button>
              ) : null}
              {draft.id && !stock ? (
                <button
                  className="secondary-button shop__delete-item"
                  disabled={pending}
                  onClick={() => void removeDraftItem()}
                  type="button"
                >
                  <Trash2 aria-hidden="true" size={15} /> Löschen
                </button>
              ) : null}
              <button
                className="secondary-button"
                onClick={closeDraft}
                type="button"
              >
                Abbrechen
              </button>
              <button
                className="primary-button"
                disabled={pending || preparingPhotos}
                type="submit"
              >
                {pending ? "Speichert …" : "Speichern"}
              </button>
            </div>
          </form>
        </div>
      ) : null}
    </>
  );
}

/**
 * «Bestellen für»: search over all people of the tenant, including Entra
 * people who never signed in (their account is prepared on ordering).
 */
function ShopPersonPicker({
  people,
  value,
  onChange,
}: {
  people: { id: string; name: string; jobTitle: string | null }[];
  value: string;
  onChange: (id: string) => void;
}) {
  const [query, setQuery] = useState("");
  const selected = people.find((person) => person.id === value) ?? null;
  const term = query.trim().toLocaleLowerCase("de-CH");
  const matches = term
    ? people
        .filter((person) =>
          [person.name, person.jobTitle ?? ""].some((text) =>
            text.toLocaleLowerCase("de-CH").includes(term),
          ),
        )
        .slice(0, 30)
    : [];
  return (
    <div className="shop__person-picker">
      <span>Bestellen für</span>
      {selected ? (
        <div className="shop__person-picker-selected">
          <strong>{selected.name}</strong>
          {selected.jobTitle ? <small>{selected.jobTitle}</small> : null}
          <button
            className="text-button"
            onClick={() => {
              onChange("");
              setQuery("");
            }}
            type="button"
          >
            Ändern
          </button>
        </div>
      ) : (
        <>
          <input
            aria-label="Person suchen"
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Mich selbst – oder Name suchen …"
            type="search"
            value={query}
          />
          {term ? (
            <ul className="shop__person-picker-results" role="listbox">
              {matches.length === 0 ? (
                <li className="shop__muted">Keine Person gefunden.</li>
              ) : (
                matches.map((person) => (
                  <li key={person.id}>
                    <button
                      onClick={() => {
                        onChange(person.id);
                        setQuery("");
                      }}
                      role="option"
                      aria-selected={false}
                      type="button"
                    >
                      <strong>{person.name}</strong>
                      {person.jobTitle ? (
                        <small>{person.jobTitle}</small>
                      ) : null}
                    </button>
                  </li>
                ))
              )}
            </ul>
          ) : null}
        </>
      )}
    </div>
  );
}
