import type { KaishaClient } from "@kaisha/client";
import { memo } from "react";
import { tokenize } from "./format";
import { issueUrl } from "./route";
import { useSelector } from "./useSelector";

/** Message and issue text with links, code, @mentions and issue references. */
export const Body = memo(function Body({ client, text }: { client: KaishaClient; text: string }) {
  const names = useSelector(client, (s) => Object.values(s.users).map((u) => u.name.toLowerCase()));
  const myName = useSelector(client, (s) => s.me?.name.toLowerCase());
  return (
    <div className="body">
      {tokenize(text).map((t, i) => {
        switch (t.kind) {
          case "text":
            return t.text;
          case "code":
            return <code key={i}>{t.text}</code>;
          case "block":
            return <pre key={i}>{t.text}</pre>;
          case "link":
            return (
              <a key={i} href={t.text} target="_blank" rel="noreferrer">
                {t.text}
              </a>
            );
          case "issue":
            return (
              <a key={i} href={issueUrl(t.number)}>
                {t.text}
              </a>
            );
          case "mention": {
            const name = t.name.toLowerCase();
            if (!names.includes(name)) return t.text;
            return (
              <span key={i} className={`mention ${name === myName ? "mine" : ""}`}>
                {t.text}
              </span>
            );
          }
        }
      })}
    </div>
  );
});
