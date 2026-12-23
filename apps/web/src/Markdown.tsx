import type { KaishaClient } from "@kaisha/client";
import { REF } from "@kaisha/protocol";
import type { MarkedToken, Token } from "marked";
import { Fragment, memo, useMemo, type ReactNode } from "react";
import { Named } from "./Body";
import { parseMarkdown, toggleCheckbox } from "./markdown";

const isRef = new RegExp(`^${REF.source}$`);

/** Markdown as it reads. Checkboxes can be ticked if `onText` takes the changed text. */
export const Markdown = memo(function Markdown({ client, text, onText }: { client: KaishaClient; text: string; onText?: (text: string) => void }) {
  const tokens = useMemo(() => parseMarkdown(text), [text]);
  let boxes = 0; // counted while drawing, which goes from top to bottom

  const all = (list: readonly Token[] | undefined, isLink = false): ReactNode => list?.map((t, i) => <Fragment key={i}>{draw(t, isLink)}</Fragment>);
  /** What's named in a link doesn't link by itself. */
  const draw = (token: Token, isLink: boolean): ReactNode => {
    const t = token as MarkedToken;
    switch (t.type) {
      case "space":
      case "def":
        return null;
      case "heading": {
        const Heading = `h${t.depth}` as "h1";
        return <Heading>{all(t.tokens)}</Heading>;
      }
      case "paragraph":
        return <p>{all(t.tokens)}</p>;
      case "blockquote":
        return <blockquote>{all(t.tokens)}</blockquote>;
      case "code":
        return (
          <pre>
            <code>{t.text}</code>
          </pre>
        );
      case "hr":
        return <hr />;
      case "list": {
        const items = t.items.map((item, i) => (
          <li key={i} className={item.task ? "task" : undefined}>
            {all(item.tokens)}
          </li>
        ));
        return t.ordered ? <ol start={Number(t.start) || 1}>{items}</ol> : <ul>{items}</ul>;
      }
      case "checkbox": {
        const index = boxes++;
        return (
          <input
            type="checkbox"
            aria-label="Done"
            checked={t.checked}
            disabled={!onText}
            onChange={() => onText?.(toggleCheckbox(text, index))}
          />
        );
      }
      case "table":
        return (
          <div className="table">
            <table>
              <thead>
                <tr>
                  {t.header.map((cell, i) => (
                    <th key={i} style={{ textAlign: cell.align ?? undefined }}>
                      {all(cell.tokens)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {t.rows.map((row, i) => (
                  <tr key={i}>
                    {row.map((cell, n) => (
                      <td key={n} style={{ textAlign: cell.align ?? undefined }}>
                        {all(cell.tokens)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );
      case "strong":
        return <strong>{all(t.tokens, isLink)}</strong>;
      case "em":
        return <em>{all(t.tokens, isLink)}</em>;
      case "del":
        return <del>{all(t.tokens, isLink)}</del>;
      case "codespan":
        return <code>{t.text}</code>;
      case "br":
        return <br />;
      case "link":
        // To a Markdown parser, <company:id> is a web address.
        if (isRef.test(t.raw)) return <Named client={client} text={t.raw} />;
        if (t.href.startsWith("#")) return <a href={t.href}>{all(t.tokens, true)}</a>;
        if (!/^(https?|mailto):/i.test(t.href)) return t.raw;
        return (
          <a href={t.href} target="_blank" rel="noreferrer">
            {all(t.tokens, true)}
          </a>
        );
      case "image":
        // Loading it would tell whoever hosts it that this was read.
        return /^https?:/i.test(t.href) ? (
          <a href={t.href} target="_blank" rel="noreferrer">
            {t.text || t.href}
          </a>
        ) : (
          t.raw
        );
      case "text":
        if ("tokens" in t && t.tokens) return all(t.tokens, isLink);
        return isLink ? t.text : <Named client={client} text={t.text} />;
      case "escape":
        return t.text;
      default:
        return token.raw; // HTML, as the text it is
    }
  };
  return <div className="markdown">{all(tokens)}</div>;
});

