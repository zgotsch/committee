import type { ReactNode } from "react";

interface MarkdownArticleProps {
  source: string;
  compact?: boolean;
}

function inline(source: string): ReactNode[] {
  const parts = source.split(/(`[^`]+`|\*\*[^*]+\*\*|\[[^\]]+\]\([^)]+\))/g);

  return parts.map((part, index) => {
    if (part.startsWith("`") && part.endsWith("`")) {
      return <code key={index}>{part.slice(1, -1)}</code>;
    }
    if (part.startsWith("**") && part.endsWith("**")) {
      return <strong key={index}>{part.slice(2, -2)}</strong>;
    }
    const link = part.match(/^\[([^\]]+)\]\(([^)]+)\)$/);
    if (link) {
      const href = link[2] ?? "";
      const label = link[1] ?? "";
      const isSafe = /^(https?:|mailto:|\/)/.test(href);
      return isSafe ? (
        <a href={href} key={index} rel="noreferrer" target="_blank">
          {label}
        </a>
      ) : (
        <span key={index}>{label}</span>
      );
    }
    return part;
  });
}

export function MarkdownArticle({ source, compact = false }: MarkdownArticleProps) {
  const lines = source.replace(/\r\n/g, "\n").split("\n");
  const blocks: ReactNode[] = [];
  let cursor = 0;

  while (cursor < lines.length) {
    const line = lines[cursor] ?? "";

    if (!line.trim()) {
      cursor += 1;
      continue;
    }

    if (line.startsWith("```")) {
      const language = line.slice(3).trim();
      const code: string[] = [];
      cursor += 1;
      while (cursor < lines.length && !(lines[cursor] ?? "").startsWith("```")) {
        code.push(lines[cursor] ?? "");
        cursor += 1;
      }
      cursor += 1;
      blocks.push(
        <div className="code-block" key={`code-${cursor}`}>
          {language && <span className="code-language">{language}</span>}
          <pre>
            <code>{code.join("\n")}</code>
          </pre>
        </div>,
      );
      continue;
    }

    const heading = line.match(/^(#{1,4})\s+(.+)$/);
    if (heading) {
      const level = (heading[1] ?? "#").length;
      const content = inline(heading[2] ?? "");
      const Heading = `h${level}` as "h1" | "h2" | "h3" | "h4";
      blocks.push(<Heading key={`heading-${cursor}`}>{content}</Heading>);
      cursor += 1;
      continue;
    }

    if (/^[-*]\s+/.test(line)) {
      const items: string[] = [];
      while (cursor < lines.length && /^[-*]\s+/.test(lines[cursor] ?? "")) {
        items.push((lines[cursor] ?? "").replace(/^[-*]\s+/, ""));
        cursor += 1;
      }
      blocks.push(
        <ul key={`list-${cursor}`}>
          {items.map((item, index) => (
            <li key={index}>{inline(item)}</li>
          ))}
        </ul>,
      );
      continue;
    }

    if (/^\d+\.\s+/.test(line)) {
      const items: string[] = [];
      while (cursor < lines.length && /^\d+\.\s+/.test(lines[cursor] ?? "")) {
        items.push((lines[cursor] ?? "").replace(/^\d+\.\s+/, ""));
        cursor += 1;
      }
      blocks.push(
        <ol key={`ordered-${cursor}`}>
          {items.map((item, index) => (
            <li key={index}>{inline(item)}</li>
          ))}
        </ol>,
      );
      continue;
    }

    if (line.startsWith("> ")) {
      const quote: string[] = [];
      while (cursor < lines.length && (lines[cursor] ?? "").startsWith("> ")) {
        quote.push((lines[cursor] ?? "").slice(2));
        cursor += 1;
      }
      blocks.push(<blockquote key={`quote-${cursor}`}>{inline(quote.join(" "))}</blockquote>);
      continue;
    }

    if (/^---+$/.test(line.trim())) {
      blocks.push(<hr key={`rule-${cursor}`} />);
      cursor += 1;
      continue;
    }

    const paragraph: string[] = [line];
    cursor += 1;
    while (
      cursor < lines.length &&
      (lines[cursor] ?? "").trim() &&
      !/^(#{1,4})\s+/.test(lines[cursor] ?? "") &&
      !/^([-*]\s+|\d+\.\s+|>\s|```|---+$)/.test(lines[cursor] ?? "")
    ) {
      paragraph.push(lines[cursor] ?? "");
      cursor += 1;
    }
    blocks.push(<p key={`paragraph-${cursor}`}>{inline(paragraph.join(" "))}</p>);
  }

  return <article className={`markdown-article${compact ? " markdown-compact" : ""}`}>{blocks}</article>;
}
