import {
  selectChannels,
  selectDmWith,
  selectInboxUnread,
  selectIsMainBroken,
  selectIssue,
  selectOpenThreadParent,
  selectTeam,
  selectWaiting,
  type KaishaClient,
} from "@kaisha/client";
import type { Message, NewIssue, User } from "@kaisha/protocol";
import { useCallback, useEffect, useState } from "react";
import { AgentTag } from "./AgentTag";
import { UPDATE_URL, useAppUpdate } from "./android";
import { CallBar, CallCount, CallStage, Ringing } from "./Calls";
import { ChannelPane, ThreadPane } from "./Chat";
import { CodePage } from "./Code";
import { issueFromMessage } from "./format";
import { CustomersPage } from "./Customers";
import { InboxPage } from "./Inbox";
import { IssuePage, IssuesPage, NewIssueDialog, useShortcut } from "./Issues";
import { readable } from "./mentions";
import { prepareEditor } from "./LazyEditor";
import { MailPage, MailThreadPage, NewMailDialog } from "./Mail";
import { CODE_URL, CUSTOMERS_URL, INBOX_URL, ISSUES_URL, MAIL_URL, RESOURCES_URL, SUPPORT_URL, channelUrl, parseRoute, type Route } from "./route";
import { ResourcePage, ResourcesPage } from "./Resources";
import { SearchDialog } from "./Search";
import { SettingsDialog } from "./Settings";
import { ConfirmSignIn, SignIn } from "./SignIn";
import { ConversationPage, SupportPage } from "./Support";
import { useHash } from "./useHash";
import { useSelector } from "./useSelector";
import { prepareCalls } from "./voice";

type ClientProp = { client: KaishaClient };

export function App({ client }: ClientProp) {
  const status = useSelector(client, (s) => s.status);
  const signedIn = useSelector(client, (s) => s.me !== null);
  const route = parseRoute(useHash());
  if (route.page === "signin") return <ConfirmSignIn client={client} token={route.token} />;
  if (status === "signed-out") return <SignIn client={client} />;
  if (!signedIn) {
    return <div className="center muted">{status === "offline" ? "Can't reach Kaisha. Retrying…" : "Loading…"}</div>;
  }
  return <Workspace client={client} route={route} />;
}

const NARROW = "(max-width: 700px)";

/** Makes the client show whatever the URL says. */
function useRoute(client: KaishaClient, route: Route): void {
  const general = useSelector(client, (s) => {
    const channels = selectChannels(s);
    return (channels.find((c) => c.name === "general") ?? channels[0])?.id;
  });
  const channelId = useSelector(client, (s) => {
    if (route.page === "channel") return s.channels[route.channelId] ? route.channelId : null;
    return route.page === "issue" ? (selectIssue(s, route.number)?.channelId ?? null) : null;
  });
  const mailId = route.page === "mail-thread" ? route.threadId : null;
  useEffect(() => client.openMail(mailId), [client, mailId]);
  const conversationId = route.page === "conversation" ? route.conversationId : null;
  useEffect(() => client.openConversation(conversationId), [client, conversationId]);
  const resourceId = route.page === "resource" ? route.resourceId : null;
  useEffect(() => client.openResource(resourceId), [client, resourceId]);
  const messageId = "messageId" in route ? route.messageId : null;

  useEffect(() => {
    if (channelId && messageId) {
      client.showMessage(channelId, messageId).catch((err: Error) => client.notify(err.message));
    } else client.openChannel(channelId);
  }, [client, channelId, messageId]);

  // On a phone the empty route shows the sidebar as its own screen.
  useEffect(() => {
    if (route.page === "home" && general && !matchMedia(NARROW).matches) location.replace(channelUrl(general));
  }, [route.page, general]);
}

function Workspace({ client, route }: ClientProp & { route: Route }) {
  const [draft, setDraft] = useState<Partial<NewIssue> | null>(null);
  const [searching, setSearching] = useState(false);
  const [settings, setSettings] = useState(false);
  const [newMail, setNewMail] = useState(false);
  const hasThread = useSelector(client, (s) => selectOpenThreadParent(s) !== null);
  const attention = useSelector(client, selectInboxUnread);
  useRoute(client, route);

  useEffect(() => {
    document.title = attention ? `(${attention}) Kaisha` : "Kaisha";
    navigator.setAppBadge?.(attention).catch(() => {});
  }, [attention]);

  useShortcut((k) => {
    if (k === "c") setDraft({});
    else if (k === "Escape") client.closeThread();
    else return false;
    return true;
  });
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setSearching(true);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  useEffect(() => {
    const timer = setTimeout(prepareEditor, 1500); // after what's on screen has loaded
    return () => clearTimeout(timer);
  }, []);
  const canCall = useSelector(client, (s) => s.calls !== null);
  useEffect(() => {
    if (!canCall) return;
    const timer = setTimeout(prepareCalls, 3000);
    return () => clearTimeout(timer);
  }, [canCall]);

  const makeIssue = useCallback((m: Message) => setDraft(issueFromMessage(m, (text) => readable(client.getState(), text))), [client]);
  const showThread = hasThread && route.page === "channel";

  return (
    <div className="app">
      <CallBar client={client} />
      <CallStage client={client} />
      <Ringing client={client} answering={route.page === "channel" && route.isAnswering ? route.channelId : null} />
      <div className={`workspace ${showThread ? "with-thread" : ""} ${route.page === "home" ? "at-home" : ""}`}>
        <Sidebar client={client} route={route} onSearch={() => setSearching(true)} onSettings={() => setSettings(true)} />
        {route.page === "inbox" ? (
          <InboxPage client={client} />
        ) : route.page === "mail" ? (
          <MailPage client={client} onNew={() => setNewMail(true)} />
        ) : route.page === "mail-thread" ? (
          <MailThreadPage key={route.threadId} client={client} threadId={route.threadId} />
        ) : route.page === "support" ? (
          <SupportPage client={client} />
        ) : route.page === "conversation" ? (
          <ConversationPage key={route.conversationId} client={client} id={route.conversationId} onMakeIssue={setDraft} />
        ) : route.page === "customers" ? (
          <CustomersPage client={client} companyId={route.companyId} />
        ) : route.page === "issues" ? (
          <IssuesPage client={client} onNew={() => setDraft({})} />
        ) : route.page === "resources" ? (
          <ResourcesPage client={client} />
        ) : route.page === "resource" ? (
          <ResourcePage key={route.resourceId} client={client} id={route.resourceId} />
        ) : route.page === "code" ? (
          <CodePage client={client} />
        ) : route.page === "issue" ? (
          <IssuePage client={client} number={route.number} />
        ) : (
          <ChannelPane client={client} onMakeIssue={makeIssue} />
        )}
        {showThread && <ThreadPane client={client} onMakeIssue={makeIssue} />}
        {draft && <NewIssueDialog client={client} initial={draft} onClose={() => setDraft(null)} />}
        {searching && <SearchDialog client={client} onClose={() => setSearching(false)} />}
        {settings && <SettingsDialog client={client} onClose={() => setSettings(false)} />}
        {newMail && <NewMailDialog client={client} onClose={() => setNewMail(false)} />}
        <Notice client={client} />
        <AppUpdate />
      </div>
    </div>
  );
}

function AppUpdate() {
  const outdated = useAppUpdate();
  const [later, setLater] = useState(false);
  if (!outdated || later) return null;
  return (
    <div className="notice" role="status">
      There's a new version of the app.
      <a href={UPDATE_URL}>Update</a>
      <button className="icon" aria-label="Later" onClick={() => setLater(true)}>
        ×
      </button>
    </div>
  );
}

function Notice({ client }: ClientProp) {
  const text = useSelector(client, (s) => s.notice);
  useEffect(() => {
    if (!text) return;
    const timer = setTimeout(() => client.notify(null), 6000);
    return () => clearTimeout(timer);
  }, [client, text]);
  if (!text) return null;
  return (
    <div className="notice" role="alert">
      {text}
      <button className="icon" aria-label="Dismiss" onClick={() => client.notify(null)}>
        ×
      </button>
    </div>
  );
}

const STATUS_TEXT = { online: "Online", connecting: "Connecting…", offline: "Offline. Messages will send when you're back." };

function Sidebar({
  client,
  route,
  onSearch,
  onSettings,
}: ClientProp & { route: Route; onSearch: () => void; onSettings: () => void }) {
  const channels = useSelector(client, selectChannels);
  const team = useSelector(client, selectTeam);
  const activeId = useSelector(client, (s) => s.activeChannelId);
  const unread = useSelector(client, (s) => s.unread);
  const mailbox = useSelector(client, (s) => s.mailbox);
  const inboxUnread = useSelector(client, selectInboxUnread);
  const issueMentions = useSelector(client, (s) =>
    Object.values(s.issues).reduce((n, i) => n + (s.unread[i.channelId]?.mentions ?? 0), 0),
  );
  const waiting = useSelector(client, selectWaiting);
  const hasRepos = useSelector(client, (s) => Object.keys(s.repos).length > 0);
  const isMainBroken = useSelector(client, selectIsMainBroken);
  const status = useSelector(client, (s) => s.status);
  const me = useSelector(client, (s) => s.me);

  const go = (opening: Promise<{ id: string }>) =>
    opening.then(
      (c) => (location.hash = channelUrl(c.id)),
      (err: Error) => client.notify(err.message),
    );

  return (
    <aside className="sidebar">
      <div className="brand">Kaisha</div>
      <nav>
        <button className="channel" onClick={onSearch}>
          Search <kbd>{/Mac|iPhone|iPad/.test(navigator.platform) ? "⌘K" : "Ctrl K"}</kbd>
        </button>
        <a href={INBOX_URL} className={`channel ${route.page === "inbox" ? "active" : ""} ${inboxUnread ? "unread" : ""}`}>
          Inbox {inboxUnread > 0 && <span className="badge">{inboxUnread}</span>}
        </a>
        {mailbox && (
          <a href={MAIL_URL} className={`channel ${route.page === "mail" || route.page === "mail-thread" ? "active" : ""}`}>
            Email
          </a>
        )}
        <a href={ISSUES_URL} className={`channel ${route.page === "issues" || route.page === "issue" ? "active" : ""}`}>
          Issues {issueMentions > 0 && <span className="badge">{issueMentions}</span>}
        </a>
        <a href={RESOURCES_URL} className={`channel ${route.page === "resources" || route.page === "resource" ? "active" : ""}`}>
          Resources
        </a>
        {hasRepos && (
          <a href={CODE_URL} className={`channel ${route.page === "code" ? "active" : ""}`}>
            Code {isMainBroken && <span className="badge">main is broken</span>}
          </a>
        )}
        <a href={SUPPORT_URL} className={`channel ${route.page === "support" || route.page === "conversation" ? "active" : ""}`}>
          Support {waiting > 0 && <span className="badge">{waiting}</span>}
        </a>
        <a href={CUSTOMERS_URL} className={`channel ${route.page === "customers" ? "active" : ""}`}>
          Customers
        </a>
        <div className="section">
          <span>Channels</span>
          <button
            className="icon"
            aria-label="New channel"
            title="New channel"
            onClick={() => {
              const name = prompt("New channel name");
              if (name) void go(client.createChannel(name));
            }}
          >
            +
          </button>
        </div>
        {channels.map((c) => {
          const u = c.id === activeId ? undefined : unread[c.id];
          return (
            <a
              key={c.id}
              href={channelUrl(c.id)}
              className={`channel ${c.id === activeId ? "active" : ""} ${u ? "unread" : ""}`}
            >
              <span># {c.name}</span>
              <CallCount client={client} channelId={c.id} />
              {u && u.mentions > 0 && <span className="badge">{u.mentions}</span>}
            </a>
          );
        })}
        <div className="section">
          <span>People</span>
        </div>
        {team.map((u) => (
          <Person key={u.id} client={client} user={u} name={u.id === me?.id ? `${u.name} (you)` : u.name} onOpen={go} />
        ))}
      </nav>
      <button className="me" title="Settings" onClick={onSettings}>
        <span className={`dot ${status}`} title={STATUS_TEXT[status as keyof typeof STATUS_TEXT]} />
        <span className="grow">{me?.name}</span>
        <span className="muted">Settings</span>
      </button>
    </aside>
  );
}

function Person({
  client,
  user,
  name,
  onOpen,
}: ClientProp & { user: User; name: string; onOpen: (opening: Promise<{ id: string }>) => void }) {
  const dm = useSelector(client, (s) => selectDmWith(s, user.id));
  const active = useSelector(client, (s) => dm !== null && s.activeChannelId === dm.id);
  const count = useSelector(client, (s) => (dm && !active ? (s.unread[dm.id]?.count ?? 0) : 0));
  return (
    <button
      className={`channel ${active ? "active" : ""} ${count ? "unread" : ""}`}
      onClick={() => onOpen(dm ? Promise.resolve(dm) : client.openDm(user.id))}
    >
      <span>
        {name} <AgentTag client={client} user={user} />
      </span>
      {dm && <CallCount client={client} channelId={dm.id} />}
      {count > 0 && <span className="badge">{count}</span>}
    </button>
  );
}
