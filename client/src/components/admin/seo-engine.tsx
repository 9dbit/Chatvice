import { CHATVICE_BRAND, keywordStrategy, searchGroupLabels, type SearchGroup } from "@shared/seo-brand";
import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";
import { scopeLabels, SEO_SCOPES, type SeoScope } from "@shared/seo-content";
import type {
  SeoItem,
  SeoDraft,
  SeoSettings,
  SeoSource,
} from "@shared/seo-engine";

const input =
  "w-full rounded-xl bg-background px-4 py-3 text-sm outline-none focus:ring-2 focus:ring-purple-500";
const button =
  "rounded-full bg-purple-600 px-5 py-2.5 text-sm font-semibold text-white disabled:opacity-40";
const secondary =
  "rounded-full bg-muted px-5 py-2.5 text-sm font-semibold disabled:opacity-40";
const labels: Record<string, string> = {
  opportunity: "Peluang",
  queued: "Antrean",
  generating: "Sedang ditulis",
  draft: "Draft / review",
  approved: "Disetujui",
  scheduled: "Terjadwal",
  published: "Terbit",
  failed: "Perlu diperbaiki",
};
function date(value: string | null) {
  return value
    ? new Date(value).toLocaleString("id-ID", {
        timeZone: "Asia/Jakarta",
        dateStyle: "medium",
        timeStyle: "short",
      }) + " WIB"
    : "—";
}
function localSchedule() {
  return new Date(Date.now() + 3600000 + 7 * 3600000)
    .toISOString()
    .slice(0, 16);
}
export default function SeoEngine() {
  const { toast } = useToast();
  const { data, isLoading, error } = useQuery<any>({
    queryKey: ["/api/admin/seo"],
    refetchInterval: 15000,
  });
  const [tab, setTab] = useState("Strategi Brand"),
    [busy, setBusy] = useState(false),
    [selected, setSelected] = useState<string | null>(null);
  const [keyword, setKeyword] = useState(""),
    [scope, setScope] = useState<SeoScope>("toko-online"),
    [format, setFormat] = useState("guide"),
    [target, setTarget] = useState("");
  const [draft, setDraft] = useState<SeoDraft | null>(null),
    [sources, setSources] = useState<SeoSource[]>([]),
    [revision, setRevision] = useState(0),
    [attest, setAttest] = useState(false),
    [when, setWhen] = useState(localSchedule);
  const [settings, setSettings] = useState<SeoSettings | null>(null),
    [importRows, setImportRows] = useState(""),
    [revisions, setRevisions] = useState<any[]>([]);
  const items: SeoItem[] = data?.items || [],
    item = items.find((i) => i.id === selected);
  useEffect(() => {
    if (data?.settings && !settings) setSettings(data.settings);
  }, [data?.settings, settings]);
  const open = (i: SeoItem) => {
    setSelected(i.id);
    setDraft(i.draft);
    setSources(i.sources);
    setRevision(i.revision);
    setAttest(false);
    setRevisions([]);
  };
  const run = async (url: string, method = "POST", body?: unknown) => {
    setBusy(true);
    try {
      const response = await apiRequest(method, url, body);
      const result = await response.json();
      await queryClient.invalidateQueries({ queryKey: ["/api/admin/seo"] });
      toast({ title: "Perubahan tersimpan" });
      return result;
    } catch (e: any) {
      toast({
        title: "Belum berhasil",
        description: e.message,
        variant: "destructive",
      });
      throw e;
    } finally {
      setBusy(false);
    }
  };
  const action = (url: string, method = "POST", body?: unknown) => {
    void run(url, method, body).catch(() => {});
  };
  const changed =
    !!item &&
    (JSON.stringify(draft) !== JSON.stringify(item.draft) ||
      JSON.stringify(sources) !== JSON.stringify(item.sources) ||
      revision !== item.revision);
  const save = () => {
    if (!item) return;
    void run("/api/admin/seo/items/" + item.id, "PUT", {
      draft,
      sources,
      revision,
    })
      .then((result) => {
        setRevision(result.revision);
        setDraft(result.draft);
        setAttest(false);
      })
      .catch(() => {});
  };
  const tabs = [
    "Strategi Brand",
    "Peluang",
    "Draft & Review",
    "Kalender",
    "Terbit",
    "Performa",
    "Pengaturan",
  ];
  if (isLoading)
    return (
      <p role="status" className="p-8">
        Memuat SEO Content Engine…
      </p>
    );
  if (error)
    return (
      <div className="rounded-2xl bg-red-50 text-red-800 p-6">
        Engine belum dapat dimuat. {(error as Error).message}
      </div>
    );
  const visible = items.filter((i) =>
    tab === "Draft & Review"
      ? ["draft", "queued", "generating", "failed"].includes(i.status)
      : tab === "Kalender"
        ? ["approved", "scheduled"].includes(i.status)
        : tab === "Terbit"
          ? i.status === "published"
          : i.status === "opportunity",
  );
  return (
    <div className="space-y-6 max-w-7xl">
      <div>
        <p className="text-sm text-purple-600 font-semibold">
          CHATVICE CONTENT
        </p>
        <h2 className="text-3xl font-bold mt-1">SEO Content Engine</h2>
        <p className="text-muted-foreground mt-2">
          Toko online, e-commerce, company profile dan customer service. Semua
          jadwal dalam WIB.
        </p>
      </div>
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        {["opportunity", "draft", "scheduled", "published"].map((status) => (
          <div key={status} className="rounded-2xl bg-muted p-5">
            <p className="text-sm text-muted-foreground">{labels[status]}</p>
            <p className="text-3xl font-semibold mt-2">
              {items.filter((i) => i.status === status).length}
            </p>
          </div>
        ))}
      </div>
      <div className="flex flex-wrap gap-2" role="tablist">
        {tabs.map((t) => (
          <button
            key={t}
            role="tab"
            aria-selected={tab === t}
            onClick={() => {
              setTab(t);
              setSelected(null);
            }}
            className={tab === t ? button : secondary}
          >
            {t}
          </button>
        ))}
      </div>
      {tab === "Strategi Brand" && (
        <section className="rounded-3xl bg-muted/60 p-6 space-y-5">
          <div><h3 className="text-xl font-semibold">Chatvice sebagai pusat brand</h3>
          <p className="mt-2 text-purple-600 font-medium">{CHATVICE_BRAND.positioning}</p>
          <p className="mt-2 text-sm text-muted-foreground">Homepage mengenalkan Chatvice. Halaman solusi menjawab kebutuhan calon pengguna. Variasi keyword dengan intent sama diarahkan ke satu halaman; tidak dibuat menjadi artikel yang saling bersaing.</p></div>
          <div className="overflow-x-auto"><table className="w-full text-sm text-left">
          <thead><tr><th className="p-3">Keyword utama & pendukung</th><th className="p-3">Kelompok</th><th className="p-3">Halaman target</th><th className="p-3">Prioritas</th></tr></thead>
          <tbody>{keywordStrategy.map(k => <tr key={k.keyword} className="align-top"><td className="p-3"><strong>{k.keyword}</strong><p className="text-muted-foreground mt-1">{k.variants}</p><p className="mt-2">{k.purpose}</p></td><td className="p-3">{searchGroupLabels[k.group]}</td><td className="p-3"><a href={k.path} target="_blank" rel="noreferrer" className="text-purple-600 underline">{k.path}</a></td><td className="p-3">{k.priority}</td></tr>)}</tbody>
          </table></div>
          <p className="text-sm text-muted-foreground">Prioritas berdasarkan kesesuaian produk. Volume pencarian dan persaingan belum diverifikasi. Login tetap tersedia dari navigasi resmi, dengan noindex untuk halaman utilitas.</p>
        </section>
      )}
      {tab === "Peluang" && (
        <div className="rounded-3xl bg-muted/60 p-6 space-y-4">
          <h3 className="text-xl font-semibold">Tambah kebutuhan pencarian</h3>
          <label className="block">
            Keyword atau pertanyaan
            <input
              className={input + " mt-2"}
              value={keyword}
              onChange={(e) => setKeyword(e.target.value)}
              placeholder="Contoh: cara menyiapkan FAQ toko online"
            />
          </label>
          <div className="grid md:grid-cols-3 gap-3">
            <label>
              Lingkup
              <select
                className={input + " mt-2"}
                value={scope}
                onChange={(e) => setScope(e.target.value as SeoScope)}
              >
                {SEO_SCOPES.map((s) => (
                  <option key={s} value={s}>
                    {scopeLabels[s]}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Format
              <select
                className={input + " mt-2"}
                value={format}
                onChange={(e) => setFormat(e.target.value)}
              >
                {[
                  "guide",
                  "tutorial",
                  "template",
                  "comparison",
                  "case-study",
                ].map((f) => (
                  <option key={f}>{f}</option>
                ))}
              </select>
            </label>
            <label>
              Tindakan
              <select
                className={input + " mt-2"}
                value={target}
                onChange={(e) => setTarget(e.target.value)}
              >
                <option value="">Buat artikel baru</option>
                {data.posts
                  .filter((p: any) => p.published)
                  .map((p: any) => (
                    <option key={p.id} value={p.id}>
                      Perbarui: {p.title}
                    </option>
                  ))}
              </select>
            </label>
          </div>
          <button
            disabled={busy || keyword.trim().length < 8}
            className={button}
            onClick={() =>
              void run("/api/admin/seo/items", "POST", {
                keyword,
                scope,
                format,
                locale: "id",
                action: target ? "refresh" : "create",
                ...(target ? { targetPostId: target } : {}),
              })
                .then(() => setKeyword(""))
                .catch(() => {})
            }
          >
            Tambahkan peluang
          </button>
          <p className="text-xs text-muted-foreground">
            Volume pencarian belum tersedia. Pilih pembaruan jika artikel dengan
            kebutuhan yang sama sudah ada.
          </p>
        </div>
      )}
      {["Peluang", "Draft & Review", "Kalender", "Terbit"].includes(tab) && (
        <div className="grid gap-3">
          {visible.length === 0 && (
            <p className="rounded-2xl bg-muted p-6 text-muted-foreground">
              Belum ada konten di tahap ini.
            </p>
          )}
          {visible.map((i) => (
            <div
              key={i.id}
              className="rounded-2xl bg-card p-5 shadow-sm flex flex-col md:flex-row gap-4 md:items-center md:justify-between"
            >
              <div className="min-w-0">
                <span className="text-xs text-purple-600 font-semibold">
                  {scopeLabels[i.scope as SeoScope]} · {labels[i.status]} · v
                  {i.revision}
                </span>
                <h3 className="font-semibold mt-1">
                  {i.draft?.title || i.keyword}
                </h3>
                <p className="text-xs text-muted-foreground mt-1">
                  {i.action === "refresh"
                    ? "Pembaruan URL lama"
                    : "Artikel baru"}
                  {i.scheduled_at ? " · " + date(i.scheduled_at) : ""}
                  {i.provider ? " · " + i.provider + " / " + i.model : ""}
                </p>
                {i.error && (
                  <p className="text-sm text-red-600 mt-2">{i.error}</p>
                )}
                {i.verification && (
                  <p className="text-xs mt-2">
                    Pemeriksaan live: {String(i.verification.status)} · Indeks
                    Google: belum diketahui
                  </p>
                )}
                {data.opportunities
                  ?.find((o: any) => o.id === i.id)
                  ?.related.map((p: any) => (
                    <p key={p.id} className="text-sm mt-2">
                      Artikel terkait:{" "}
                      <a
                        className="text-purple-600 underline"
                        href={p.url}
                        target="_blank"
                        rel="noreferrer"
                      >
                        {p.title}
                      </a>
                      . Pertimbangkan pembaruan.
                    </p>
                  ))}
              </div>
              <div className="flex flex-wrap gap-2 shrink-0">
                {["opportunity", "failed"].includes(i.status) && (
                  <button
                    className={button}
                    disabled={busy}
                    onClick={() =>
                      action("/api/admin/seo/items/" + i.id + "/generate")
                    }
                  >
                    Buat draft
                  </button>
                )}
                {i.draft && (
                  <button className={secondary} onClick={() => open(i)}>
                    Buka & periksa
                  </button>
                )}
                {i.slug && (
                  <a
                    className={secondary}
                    href={"/blog/" + i.slug}
                    target="_blank"
                    rel="noreferrer"
                  >
                    Lihat artikel
                  </a>
                )}
              </div>
            </div>
          ))}
        </div>
      )}
      {item && draft && (
        <section className="rounded-3xl bg-muted/60 p-5 md:p-7 space-y-5">
          <div className="flex justify-between gap-4">
            <h3 className="text-xl font-semibold">Editor · versi {revision}</h3>
            <button onClick={() => setSelected(null)} className={secondary}>
              Tutup
            </button>
          </div>
          <div className="grid xl:grid-cols-2 gap-6">
            <div className="space-y-4">
              <label className="block">
                Judul
                <input
                  className={input + " mt-2"}
                  value={draft.title}
                  onChange={(e) => {
                    setDraft({ ...draft, title: e.target.value });
                    setAttest(false);
                  }}
                />
              </label>
              <label className="block">
                Ringkasan
                <textarea
                  className={input + " mt-2"}
                  value={draft.excerpt}
                  onChange={(e) =>
                    setDraft({ ...draft, excerpt: e.target.value })
                  }
                />
              </label>
              <label className="block">
                Deskripsi pencarian
                <textarea
                  className={input + " mt-2"}
                  value={draft.metaDescription}
                  onChange={(e) =>
                    setDraft({ ...draft, metaDescription: e.target.value })
                  }
                />
              </label>
              <label className="block">
                Isi artikel (HTML)
                <textarea
                  className={input + " mt-2 min-h-72 font-mono"}
                  value={draft.content}
                  onChange={(e) => {
                    setDraft({ ...draft, content: e.target.value });
                    setAttest(false);
                  }}
                />
              </label>
              <button
                disabled={
                  busy || ["queued", "generating"].includes(item.status)
                }
                className={button}
                onClick={save}
              >
                Simpan draft & periksa
              </button>
            </div>
            <div>
              <h4 className="font-semibold mb-3">Pratinjau</h4>
              <iframe
                title="Pratinjau artikel"
                sandbox=""
                className="w-full h-[640px] rounded-2xl bg-white"
                srcDoc={
                  '<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'"><style>body{font:16px/1.7 system-ui;padding:24px;color:#202234}a{color:#7c3aed}table{border-collapse:collapse;width:100%}td,th{border:1px solid #ddd;padding:8px}</style><h1>' +
                  draft.title.replace(/[<>&]/g, "") +
                  "</h1>" +
                  draft.content
                }
              />
            </div>
          </div>
          <details className="rounded-2xl bg-background p-5">
            <summary className="font-semibold cursor-pointer">
              Sumber fakta ({sources.length})
            </summary>
            <div className="space-y-4 mt-4">
              {sources.map((s, n) => (
                <div key={n} className="space-y-2">
                  <label className="block text-sm">
                    URL sumber
                    <input
                      className={input}
                      value={s.url}
                      onChange={(e) =>
                        setSources(
                          sources.map((v, i) =>
                            i === n ? { ...v, url: e.target.value } : v,
                          ),
                        )
                      }
                    />
                  </label>
                  <label className="block text-sm">
                    Fakta yang didukung
                    <textarea
                      className={input}
                      value={s.text}
                      onChange={(e) =>
                        setSources(
                          sources.map((v, i) =>
                            i === n ? { ...v, text: e.target.value } : v,
                          ),
                        )
                      }
                    />
                  </label>
                  <div className="flex gap-3 items-center text-xs">
                    <span>Diperiksa: {date(s.verifiedAt)}</span>
                    <button
                      className={secondary}
                      onClick={() =>
                        setSources(
                          sources.map((v, i) =>
                            i === n
                              ? { ...v, verifiedAt: new Date().toISOString() }
                              : v,
                          ),
                        )
                      }
                    >
                      Sudah saya periksa
                    </button>
                    <button
                      onClick={() =>
                        setSources(sources.filter((_, i) => i !== n))
                      }
                    >
                      Hapus
                    </button>
                  </div>
                </div>
              ))}
              <button
                className={secondary}
                onClick={() =>
                  setSources([
                    ...sources,
                    {
                      id: "source-" + Date.now(),
                      url: "https://",
                      text: "",
                      verifiedAt: new Date().toISOString(),
                    },
                  ])
                }
              >
                + Tambah sumber
              </button>
            </div>
          </details>
          <div className="rounded-2xl bg-background p-5">
            <h4 className="font-semibold mb-3">Hasil pemeriksaan</h4>
            {item.checks.length ? (
              item.checks.map((c, n) => (
                <p
                  key={n}
                  className={
                    "text-sm my-2 " +
                    (c.severity === "error" ? "text-red-600" : "text-amber-700")
                  }
                >
                  {c.severity === "error" ? "Perlu diperbaiki" : "Periksa"}:{" "}
                  {c.message}
                </p>
              ))
            ) : (
              <p className="text-sm text-muted-foreground">
                Pemeriksaan otomatis tidak menemukan masalah. Akurasi tetap
                perlu ditinjau editor.
              </p>
            )}
            <p className="text-xs mt-3 text-muted-foreground">
              Token tercatat: {item.tokens.toLocaleString()} · Biaya mengikuti
              tarif provider; nominal belum dihitung.
            </p>
          </div>
          {item.status === "draft" && (
            <div className="space-y-3">
              <label className="flex items-start gap-3">
                <input
                  type="checkbox"
                  checked={attest}
                  onChange={(e) => setAttest(e.target.checked)}
                  className="mt-1"
                />
                <span>
                  Saya sudah memeriksa fakta, sumber, kemampuan produk dan
                  pratinjau versi ini.
                </span>
              </label>
              <button
                className={button}
                disabled={
                  busy ||
                  changed ||
                  !attest ||
                  item.checks.some((c) => c.severity === "error")
                }
                onClick={() =>
                  action(
                    "/api/admin/seo/items/" + item.id + "/approve",
                    "POST",
                    { revision, attestFacts: true },
                  )
                }
              >
                Setujui versi {revision}
              </button>
              {changed && (
                <p className="text-sm text-amber-700">
                  Simpan perubahan sebelum menyetujui.
                </p>
              )}
            </div>
          )}
          {item.status === "approved" && (
            <div className="flex flex-wrap items-end gap-3">
              <label>
                Waktu terbit (WIB)
                <input
                  type="datetime-local"
                  className={input + " mt-2"}
                  value={when}
                  onChange={(e) => setWhen(e.target.value)}
                />
              </label>
              <button
                className={button}
                disabled={busy || changed}
                onClick={() =>
                  action(
                    "/api/admin/seo/items/" + item.id + "/schedule",
                    "POST",
                    {
                      revision,
                      at: new Date(when + ":00+07:00").toISOString(),
                    },
                  )
                }
              >
                Jadwalkan publikasi
              </button>
            </div>
          )}
          <div className="flex flex-wrap gap-3">
            {["approved", "scheduled", "published", "failed"].includes(
              item.status,
            ) && (
              <button
                className={secondary}
                disabled={busy}
                onClick={() =>
                  action("/api/admin/seo/items/" + item.id + "/revise")
                }
              >
                Buka revisi baru
              </button>
            )}
            {item.status === "published" && (
              <button
                className={secondary}
                disabled={busy}
                onClick={() =>
                  action("/api/admin/seo/items/" + item.id + "/verify")
                }
              >
                Periksa halaman live
              </button>
            )}
            <button
              className={secondary}
              onClick={() =>
                void apiRequest(
                  "GET",
                  "/api/admin/seo/items/" + item.id + "/revisions",
                )
                  .then((r) => r.json())
                  .then(setRevisions)
                  .catch(() => {})
              }
            >
              Riwayat versi
            </button>
          </div>
          {revisions.map((r) => (
            <div
              key={r.revision}
              className="rounded-xl bg-background p-3 flex justify-between gap-3 text-sm"
            >
              <span>
                v{r.revision} · {date(r.created_at)} · {r.actor}
              </span>
              <button
                disabled={busy || item.status !== "draft"}
                onClick={() =>
                  void run(
                    "/api/admin/seo/items/" + item.id + "/restore",
                    "POST",
                    { revision, restoreRevision: r.revision },
                  )
                    .then((result) => {
                      setDraft(result.draft);
                      setRevision(result.revision);
                      setSources(r.snapshot.sources);
                      setAttest(false);
                    })
                    .catch(() => {})
                }
              >
                Pulihkan ke draft
              </button>
            </div>
          ))}
        </section>
      )}
      {tab === "Performa" && (
        <div className="space-y-5">
          <div className="rounded-3xl bg-muted/60 p-6">
            <h3 className="text-xl font-semibold">28 hari terakhir</h3>
            <p className="text-sm text-muted-foreground my-3">
              Event dari browser adalah indikasi alur pengunjung. Aktivasi
              widget dan pembayaran belum diatribusikan. Status indeks Google
              belum terhubung.
            </p>
            <div className="grid sm:grid-cols-2 lg:grid-cols-4 gap-3">
              {["landing", "demo", "register_click", "signup_complete"].map(
                (event) => (
                  <div className="rounded-2xl bg-background p-4" key={event}>
                    <p className="text-sm">
                      {
                        {
                          landing: "Kunjungan halaman",
                          demo: "Coba demo",
                          register_click: "Klik daftar",
                          signup_complete: "Signup selesai (browser)",
                        }[event]
                      }
                    </p>
                    <p className="text-2xl font-bold mt-2">
                      {data.events
                        .filter((e: any) => e.event === event)
                        .reduce((a: number, e: any) => a + e.total, 0)}
                    </p>
                  </div>
                ),
              )}
            </div>
          </div>
          <div className="rounded-3xl bg-muted/60 p-6 space-y-4">
            <h3 className="text-xl font-semibold">Data Search Console</h3>
            <p className="text-sm text-muted-foreground">
              Impor data aktual agar peluang refresh dapat dinilai. Koneksi
              otomatis belum dikonfigurasi.
            </p>
            <div className="grid md:grid-cols-3 gap-3">
              {(data.searchGroups || []).map((g: {group: SearchGroup; label: string; clicks: number; impressions: number; hasData: boolean; ctr: number | null; position: number | null}) => <div key={g.group} className="rounded-2xl bg-background p-4"><h4 className="font-semibold">{g.label}</h4>{g.hasData ? <><p className="text-2xl font-bold mt-2">{g.clicks} klik</p><p className="text-sm mt-1">{g.impressions} impresi · CTR {g.ctr?.toFixed(1) ?? "—"}%</p><p className="text-sm">Posisi {g.position?.toFixed(1) ?? "—"}</p></> : <p className="text-sm text-muted-foreground mt-2">Belum ada data query yang diimpor.</p>}</div>)}
            </div>
            <p className="text-sm text-muted-foreground">Kelompok brand dipisahkan dari pencarian kategori berdasarkan teks query yang diimpor. Rentang: 28 hari lengkap terakhir dalam WIB. Data query yang disembunyikan Search Console tidak termasuk.</p>
            <label className="block">
              Data JSON
              <textarea
                className={input + " mt-2 min-h-32 font-mono"}
                value={importRows}
                onChange={(e) => setImportRows(e.target.value)}
                placeholder={
                  '[{"date":"2026-12-03","path":"/chatbot-toko-online","query":"chatbot toko online","clicks":0,"impressions":0,"position":0}]'
                }
              />
            </label>
            <button
              disabled={busy || !importRows}
              className={button}
              onClick={() => {
                try {
                  action("/api/admin/seo/search-metrics", "POST", {
                    rows: JSON.parse(importRows),
                  });
                } catch {
                  toast({
                    title: "Format JSON belum valid",
                    variant: "destructive",
                  });
                }
              }}
            >
              Impor data
            </button>
            <div className="overflow-auto">
              <table className="w-full text-sm text-left">
                <thead>
                  <tr>
                    <th className="p-3">Halaman</th>
                    <th>Klik</th>
                    <th>Impresi</th>
                    <th>Posisi</th>
                  </tr>
                </thead>
                <tbody>
                  {data.search.map((r: any) => (
                    <tr key={r.path}>
                      <td className="p-3">{r.path}</td>
                      <td>{r.clicks}</td>
                      <td>{r.impressions}</td>
                      <td>{Number(r.position).toFixed(1)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}
      {tab === "Pengaturan" && settings && (
        <div className="rounded-3xl bg-muted/60 p-6 space-y-5 max-w-3xl">
          <h3 className="text-xl font-semibold">Otomatisasi & anggaran</h3>
          <label className="flex gap-3">
            <input
              type="checkbox"
              checked={settings.autoDraft}
              onChange={(e) =>
                setSettings({ ...settings, autoDraft: e.target.checked })
              }
            />
            Buat draft otomatis dari antrean peluang
          </label>
          <label className="flex gap-3">
            <input
              type="checkbox"
              checked={settings.autoPublish}
              onChange={(e) =>
                setSettings({ ...settings, autoPublish: e.target.checked })
              }
            />
            Terbitkan otomatis versi yang disetujui dan dijadwalkan
          </label>
          <div className="grid sm:grid-cols-2 gap-4">
            {(
              [
                ["draftsPerDay", "Maksimal draft per hari", 1, 5],
                ["publishPerDay", "Maksimal publikasi per hari", 1, 10],
                ["dailyTokenLimit", "Anggaran token per hari", 20000, 500000],
                ["draftHourJakarta", "Mulai membuat draft (jam WIB)", 0, 23],
              ] as const
            ).map(([key, label, min, max]) => (
              <label key={key}>
                {label}
                <input
                  type="number"
                  min={min}
                  max={max}
                  className={input + " mt-2"}
                  value={settings[key]}
                  onChange={(e) =>
                    setSettings({ ...settings, [key]: Number(e.target.value) })
                  }
                />
              </label>
            ))}
          </div>
          <label className="block">
            Model penulisan & pemeriksaan
            <select
              className={input + " mt-2"}
              value={settings.modelId}
              onChange={(e) =>
                setSettings({ ...settings, modelId: e.target.value })
              }
            >
              <option value="active">Ikuti model AI aktif</option>
              {data.models.map((m: any) => (
                <option key={m.id} value={m.id} disabled={!m.keyConfigured}>
                  {m.name} · {m.provider} · {m.textModel}
                </option>
              ))}
            </select>
          </label>
          <p className="text-xs text-muted-foreground">
            Provider mengikuti model yang dipilih. Job mencadangkan token
            sebelum dimulai; kegagalan dengan penggunaan tidak diketahui tetap
            mengurangi anggaran sementara.
          </p>
          <button
            className={button}
            disabled={busy}
            onClick={() => action("/api/admin/seo/settings", "PUT", settings)}
          >
            Simpan pengaturan
          </button>
        </div>
      )}
      {tab === "Draft & Review" && (
        <details className="rounded-2xl bg-muted/60 p-5">
          <summary className="font-semibold cursor-pointer">
            Riwayat pekerjaan
          </summary>
          <div className="space-y-3 mt-4">
            {data.jobs.map((j: any) => (
              <div key={j.id} className="rounded-xl bg-background p-3 text-sm">
                <p>
                  {labels[j.state] || j.state} · percobaan {j.attempts} ·{" "}
                  {date(j.created_at)}
                </p>
                {j.error && <p className="text-red-600">{j.error}</p>}
                <p className="text-xs text-muted-foreground">
                  {j.provider || "Provider belum dipanggil"} {j.model || ""} ·{" "}
                  {j.tokens} token tercatat · {j.reserved_tokens} dicadangkan
                </p>
              </div>
            ))}
          </div>
        </details>
      )}
    </div>
  );
}
