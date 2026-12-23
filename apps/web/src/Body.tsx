import { selectCustomerName, selectIssue, type KaishaClient, type State } from "@kaisha/client";
import type { CustomerRef } from "@kaisha/protocol";
import { memo, useMemo } from "react";
import { tokenize } from "./format";
import { companyUrl, issueUrl, supportUrl } from "./route";
import { useSelector } from "./useSelector";

const customerUrl = (s: State, { kind, id }: CustomerRef): string =>
  kind === "request" ? supportUrl(id) : companyUrl(kind === "company" ? id : (s.contacts[id]?.companyId ?? ""));

/** Message and issue text with links, code, @mentions, issues and customers. */
export const Body = memo(function Body({ client, text }: { client: KaishaClient; text: string }) {
  const names = useSelector(client, (s) => Object.values(s.users).map((u) => u.name.toLowerCase()));
  const myName = useSelector(client, (s) => s.me?.name.toLowerCase());
  const tokens = useMemo(() => tokenize(text), [text]);
  /** What the issues and customers in it are called now, by token. */
  const titles = useSelector(client, (s) =>
    tokens.map((t) => (t.kind === "issue" ? selectIssue(s, t.number)?.title : t.kind === "customer" ? selectCustomerName(s, t.customer) : null)),
  );
  return (
    <div className="body">
      {tokens.map((t, i) => {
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
                {t.text} {titles[i]}
              </a>
            );
          case "customer":
            if (!titles[i]) return t.text;
            return (
              <a key={i} className="mention" href={customerUrl(client.getState(), t.customer)}>
                {titles[i]}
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
