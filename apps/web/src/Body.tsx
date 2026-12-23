import { selectRefName, selectIssue, type KaishaClient, type State } from "@kaisha/client";
import { unnamed, type Ref } from "@kaisha/protocol";
import { memo, useMemo } from "react";
import { tokenize } from "./format";
import { companyUrl, issueUrl, resourceUrl, supportUrl } from "./route";
import { useSelector } from "./useSelector";

const refUrl = (s: State, { kind, id }: Ref): string =>
  kind === "resource" ? resourceUrl(id) : kind === "request" ? supportUrl(id) : companyUrl(kind === "company" ? id : (s.contacts[id]?.companyId ?? ""));

type Text = { client: KaishaClient; text: string };

export const Body = (props: Text) => (
  <div className="body">
    <Named {...props} />
  </div>
);

/** Text with links, code, @mentions, issues, customers and resources. */
export const Named = memo(function Named({ client, text }: Text) {
  const names = useSelector(client, (s) => Object.values(s.users).map((u) => u.name.toLowerCase()));
  const myName = useSelector(client, (s) => s.me?.name.toLowerCase());
  const tokens = useMemo(() => tokenize(text), [text]);
  /** What the issues and others in it are called now, by token. */
  const titles = useSelector(client, (s) =>
    tokens.map((t) => (t.kind === "issue" ? selectIssue(s, t.number)?.title : t.kind === "ref" ? selectRefName(s, t.ref) : null)),
  );
  return (
    <>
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
          case "ref":
            if (!titles[i]) return unnamed(t.ref);
            return (
              <a key={i} className="mention" href={refUrl(client.getState(), t.ref)}>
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
    </>
  );
});
