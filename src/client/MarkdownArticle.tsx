import type { ReactNode } from "react";

interface MarkdownArticleProps {
  source: string;
  compact?: boolean;
}

type TableAlignment = "left" | "center" | "right" | undefined;

interface MarkdownTable {
  headers: string[];
  alignments: TableAlignment[];
  rows: string[][];
  nextCursor: number;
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

function splitTableRow(source: string): string[] | undefined {
  const value = source.trim();
  if (!value.includes("|")) return undefined;

  const cells: string[] = [];
  let cell = "";
  let inCode = false;
  for (let index = 0; index < value.length; index += 1) {
    const character = value[index] ?? "";
    const next = value[index + 1];
    if (character === "\\" && next === "|") {
      cell += "|";
      index += 1;
      continue;
    }
    if (character === "`") {
      inCode = !inCode;
      cell += character;
      continue;
    }
    if (character === "|" && !inCode) {
      cells.push(cell.trim());
      cell = "";
      continue;
    }
    cell += character;
  }
  cells.push(cell.trim());

  if (value.startsWith("|")) cells.shift();
  if (value.endsWith("|") && cells.at(-1) === "") cells.pop();
  return cells.length > 0 ? cells : undefined;
}

function tableAlignment(delimiter: string): TableAlignment | null {
  const value = delimiter.trim();
  if (!/^:?-{3,}:?$/.test(value)) return null;
  if (value.startsWith(":") && value.endsWith(":")) return "center";
  if (value.endsWith(":")) return "right";
  if (value.startsWith(":")) return "left";
  return undefined;
}

function parseTable(lines: string[], cursor: number): MarkdownTable | undefined {
  const headers = splitTableRow(lines[cursor] ?? "");
  const delimiters = splitTableRow(lines[cursor + 1] ?? "");
  if (!headers || !delimiters || headers.length !== delimiters.length) return undefined;

  const alignments = delimiters.map(tableAlignment);
  if (alignments.some((alignment) => alignment === null)) return undefined;

  const rows: string[][] = [];
  let nextCursor = cursor + 2;
  while (nextCursor < lines.length && (lines[nextCursor] ?? "").trim()) {
    const cells = splitTableRow(lines[nextCursor] ?? "");
    if (!cells) break;
    rows.push(headers.map((_, index) => cells[index] ?? ""));
    nextCursor += 1;
  }

  return {
    headers,
    alignments: alignments as TableAlignment[],
    rows,
    nextCursor,
  };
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

    const table = parseTable(lines, cursor);
    if (table) {
      blocks.push(
        <div className="markdown-table-scroll" key={`table-${cursor}`}>
          <table>
            <thead>
              <tr>
                {table.headers.map((header, index) => (
                  <th key={index} scope="col" style={{ textAlign: table.alignments[index] }}>
                    {inline(header)}
                  </th>
                ))}
              </tr>
            </thead>
            {table.rows.length > 0 && (
              <tbody>
                {table.rows.map((row, rowIndex) => (
                  <tr key={rowIndex}>
                    {row.map((cell, cellIndex) => (
                      <td key={cellIndex} style={{ textAlign: table.alignments[cellIndex] }}>
                        {inline(cell)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            )}
          </table>
        </div>,
      );
      cursor = table.nextCursor;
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
      !/^([-*]\s+|\d+\.\s+|>\s|```|---+$)/.test(lines[cursor] ?? "") &&
      !parseTable(lines, cursor)
    ) {
      paragraph.push(lines[cursor] ?? "");
      cursor += 1;
    }
    blocks.push(<p key={`paragraph-${cursor}`}>{inline(paragraph.join(" "))}</p>);
  }

  return <article className={`markdown-article${compact ? " markdown-compact" : ""}`}>{blocks}</article>;
}
