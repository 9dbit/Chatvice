import { useState } from "react";
import { Link } from "wouter";
import { solutionContent, type SeoScope } from "@shared/seo-content";
import { trackSeo } from "@/lib/seo-events";
export function IntentDemo({ scope }: { scope: SeoScope }) {
  const demo = solutionContent.find((s) => s.scope === scope)!;
  const [answer, setAnswer] = useState("");
  return (
    <section
      className="rounded-3xl bg-purple-50 dark:bg-purple-950/40 p-6 md:p-8 my-8"
      aria-label="Contoh percakapan"
    >
      <p className="text-xs font-semibold uppercase tracking-wide text-purple-600">
        Demo dengan data contoh
      </p>
      <h2 className="text-2xl font-bold mt-2 mb-3">
        Coba alur percakapan untuk website Anda
      </h2>
      <p className="text-muted-foreground mb-5">
        Pilih pertanyaan untuk melihat contoh jawaban. Demo ini memakai jawaban
        contoh, bukan data bisnis atau pesanan Anda.
      </p>
      <div className="flex flex-wrap gap-2">
        {demo.questions.map(([q, a]) => (
          <button
            key={q}
            type="button"
            onClick={() => {
              setAnswer(a);
              trackSeo("demo");
            }}
            className="rounded-full bg-white dark:bg-zinc-900 px-4 py-3 text-sm font-medium hover:bg-purple-100 focus-visible:ring-2 ring-purple-500"
          >
            {q}
          </button>
        ))}
      </div>
      {answer && (
        <p
          role="status"
          className="my-5 rounded-2xl bg-white dark:bg-zinc-900 p-5 leading-relaxed"
        >
          {answer}
        </p>
      )}
      <Link
        href={"/register?usecase=" + scope}
        onClick={() => trackSeo("register_click")}
        className="inline-flex mt-5 rounded-full bg-purple-600 px-6 py-3 text-white font-semibold"
      >
        Pasang di website saya
      </Link>
    </section>
  );
}
