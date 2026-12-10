import type { Metadata } from "next";
import { Container } from "@/components/layout/Container";
import { Card } from "@/components/ui/Card";
import { PageIntro } from "@/components/ui/PageIntro";

export const metadata: Metadata = {
  title: "Правила сообщества",
  description: "Правила общения на официальных площадках TimbraTV.",
};

const rules = [
  ["Уважение", "Без оскорблений, травли, провокаций и дискриминации."],
  ["Культура общения", "Без мата, грубости и вульгарности."],
  ["Здоровая атмосфера", "Без популяризации и романтизации алкоголя, табака и других психоактивных веществ, в том числе через стикеры и эмодзи. Нейтральное обсуждение и разговоры о здоровье допустимы."],
  ["Уместность", "Без NSFW-контента, шокирующих материалов и намеренного разжигания конфликтов."],
  ["Без спама", "Реклама, самопиар и репосты только с разрешения администрации."],
] as const;

const platforms = [
  ["Telegram", "Чат на козьем молоке и комментарии к публикациям", "https://t.me/timbratv", "Канал TimbraTV"],
  ["Discord", "Сервер «Тимбрятина»", "https://discord.com/channels/1334342043127779390", "Открыть сервер"],
  ["Twitch", "Чат трансляций", "https://www.twitch.tv/timbraTV", "Открыть канал"],
  ["YouTube", "Чат трансляций и комментарии", "https://www.youtube.com/@timbraTV", "Открыть канал"],
  ["TikTok", "Комментарии к публикациям", "https://www.tiktok.com/@timbraTV", "Открыть профиль"],
] as const;

export default function RulesPage() {
  return (
    <main id="main-content">
      <PageIntro title="Правила сообщества" subtitle="Наше маленькое стадо: место для уютного общения и взаимного уважения." />
      <section className="py-12 sm:py-16" aria-label="Правила и площадки">
        <Container>
          <div className="grid items-start gap-8 lg:grid-cols-[minmax(0,1.65fr)_minmax(0,1fr)]">
            <div className="space-y-6">
              <Card glow>
                <h2 className="font-serif text-2xl text-foreground">Пять простых правил</h2>
                <ol className="mt-6 divide-y divide-border" role="list">
                  {rules.map(([title, description], index) => (
                    <li key={title} className="flex items-start gap-4 py-5 first:pt-0 last:pb-0">
                      <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-accent-soft/35 font-semibold tabular-nums text-accent">{String(index + 1).padStart(2, "0")}</span>
                      <div className="min-w-0">
                        <h3 className="font-serif text-xl text-foreground">{title}</h3>
                        <p className="mt-1 leading-relaxed text-foreground-muted">{description}</p>
                      </div>
                    </li>
                  ))}
                </ol>
              </Card>
              <Card as="section">
                <h2 className="font-serif text-xl text-foreground">Модерация</h2>
                <p className="mt-3 leading-relaxed text-foreground-muted">В зависимости от тяжести и повторяемости нарушения модераторы могут удалить сообщение, выдать предупреждение, временно ограничить общение или заблокировать участника.</p>
              </Card>
            </div>
            <Card as="section">
              <h2 className="font-serif text-2xl text-foreground">Где действуют правила</h2>
              <p className="mt-3 text-sm leading-relaxed text-foreground-muted">Правила распространяются на общение на этих площадках TimbraTV и дополняют правила самих сервисов.</p>
              <ul className="mt-4 divide-y divide-border" role="list">
                {platforms.map(([name, scope, href, label]) => (
                  <li key={name} className="py-4 last:pb-0">
                    <h3 className="font-medium text-foreground">{name}</h3>
                    <p className="mt-1 text-sm leading-relaxed text-foreground-muted">{scope}</p>
                    <a href={href} aria-label={name + ": " + label} className="focus-ring mt-2 inline-flex min-h-11 items-center rounded text-sm font-medium text-accent underline underline-offset-4">{label}</a>
                  </li>
                ))}
              </ul>
            </Card>
          </div>
          <p className="mt-10 text-center font-serif text-lg leading-relaxed text-accent">Берегите себя и друг друга. ♡</p>
        </Container>
      </section>
    </main>
  );
}
