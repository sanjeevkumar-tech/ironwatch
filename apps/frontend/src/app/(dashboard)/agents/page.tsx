'use client';

import { useEffect, useMemo, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { formatDistanceToNow } from 'date-fns';
import { toast } from 'sonner';
import { Check, Copy, KeyRound, Loader2, Network, Plus, RadioTower, Trash2, X } from 'lucide-react';
import { useAgents, useCreateAgent, useDeleteAgent, useRotateAgentToken, type DcAgent } from '@/hooks/use-agents';
import { PageLoader } from '@/components/ui/loading-spinner';

const API_URL = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:4000/api/v1';

/** Where the agent downloads its program and connects to, as seen from the browser. */
function serverUrls() {
  const origin = typeof window === 'undefined' ? '' : window.location.origin;
  if (/^https?:\/\//.test(API_URL)) {
    const u = new URL(API_URL);
    return { server: u.origin, api: API_URL.replace(/\/+$/, '') };
  }
  return { server: origin, api: `${origin}${API_URL.replace(/\/+$/, '')}` };
}

type Platform = 'linux' | 'docker' | 'windows';

/** Where the IronWatch certificate (PEM) goes when it comes from a private CA or is self-signed. */
const CA_PATH: Record<Platform, string> = {
  linux: '/etc/ironwatch-agent-ca.pem',
  docker: '/ca.pem',
  windows: 'C:\\IronWatchAgent\\ironwatch-ca.pem',
};

function installCommand(p: Platform, o: { server: string; api: string; token: string; networks: string; privateCa: boolean }) {
  const script = `${o.api}/agents/script`;
  // ALLOW_PORTS: Redfish (443) and VNC KVM (5900-5902) only; the agent refuses every other port.
  // A private certificate is trusted through NODE_EXTRA_CA_CERTS, never by switching checks off (IW-AUD-050).
  const env = [
    `IRONWATCH_URL=${o.server}`,
    `AGENT_TOKEN=${o.token}`,
    `ALLOW_NETWORKS=${o.networks}`,
    'ALLOW_PORTS=443,5900,5901,5902',
    ...(o.privateCa ? [`NODE_EXTRA_CA_CERTS=${CA_PATH[p]}`] : []),
  ];
  const caNote = o.privateCa
    ? [`# First save IronWatch's certificate (PEM) on this machine as ${p === 'docker' ? CA_PATH.linux : CA_PATH[p]}`]
    : [];
  if (p === 'linux') {
    return [
      '# Needs Node.js 22+  (Ubuntu/Debian: curl -fsSL https://deb.nodesource.com/setup_22.x | sudo bash - && sudo apt-get install -y nodejs)',
      ...caNote,
      'sudo mkdir -p /opt/ironwatch-agent',
      `sudo curl -fsSL ${script} -o /opt/ironwatch-agent/ironwatch-agent.mjs`,
      `printf '%s\\n' ${env.map((e) => `'${e}'`).join(' ')} | sudo tee /etc/ironwatch-agent.env >/dev/null`,
      'sudo chmod 600 /etc/ironwatch-agent.env',
      "sudo tee /etc/systemd/system/ironwatch-agent.service >/dev/null <<'EOF'",
      '[Unit]',
      'Description=Webyne IronWatch DC Agent',
      'After=network-online.target',
      'Wants=network-online.target',
      '',
      '[Service]',
      'EnvironmentFile=/etc/ironwatch-agent.env',
      'ExecStart=/usr/bin/env node /opt/ironwatch-agent/ironwatch-agent.mjs',
      'Restart=always',
      'RestartSec=5',
      'DynamicUser=yes',
      'NoNewPrivileges=yes',
      'ProtectSystem=strict',
      'ProtectHome=yes',
      'PrivateTmp=yes',
      'PrivateDevices=yes',
      'ProtectKernelTunables=yes',
      'ProtectKernelModules=yes',
      'ProtectControlGroups=yes',
      'RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX',
      'CapabilityBoundingSet=',
      'SystemCallArchitectures=native',
      '',
      '[Install]',
      'WantedBy=multi-user.target',
      'EOF',
      'sudo systemctl daemon-reload && sudo systemctl enable --now ironwatch-agent',
      'journalctl -u ironwatch-agent -f    # watch it connect',
    ].join('\n');
  }
  if (p === 'docker') {
    return [
      ...caNote,
      'docker run -d --name ironwatch-agent --restart unless-stopped --network host \\',
      ...(o.privateCa ? [`  -v ${CA_PATH.linux}:${CA_PATH.docker}:ro \\`] : []),
      ...env.map((e) => `  -e ${e} \\`),
      `  node:22-alpine sh -c "wget -qO /agent.mjs ${script} && exec node /agent.mjs"`,
    ].join('\n');
  }
  return [
    '# PowerShell, on a Windows machine in the DC with Node.js 22+ installed',
    ...caNote,
    'New-Item -ItemType Directory -Force C:\\IronWatchAgent | Out-Null',
    `Invoke-WebRequest ${script} -OutFile C:\\IronWatchAgent\\ironwatch-agent.mjs`,
    ...env.map((e) => {
      const [k, ...v] = e.split('=');
      return `$env:${k}='${v.join('=')}'`;
    }),
    'node C:\\IronWatchAgent\\ironwatch-agent.mjs',
  ].join('\n');
}

function CopyBlock({ text, label }: { text: string; label: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      toast.error('Copy failed; select the text and copy it yourself');
    }
  };
  return (
    <div className="relative">
      <pre className="max-h-72 overflow-auto rounded-lg border border-border bg-muted/50 p-3 pr-12 font-mono text-[11px] leading-relaxed text-foreground">{text}</pre>
      <button
        type="button"
        onClick={copy}
        aria-label={`Copy ${label}`}
        className="absolute right-2 top-2 rounded-md border border-border bg-card p-1.5 text-muted-foreground hover:text-foreground"
      >
        {copied ? <Check className="h-3.5 w-3.5 text-emerald-500" /> : <Copy className="h-3.5 w-3.5" />}
      </button>
    </div>
  );
}

/** Shown right after an agent is added or its token replaced: the only time the token is visible. */
function InstallPanel({ agentName, token }: { agentName: string; token: string }) {
  const urls = useMemo(serverUrls, []);
  const [server, setServer] = useState(urls.server);
  const [networks, setNetworks] = useState('10.12.12.0/24,10.11.12.0/24');
  const [privateCa, setPrivateCa] = useState(false);
  const [platform, setPlatform] = useState<Platform>('linux');
  const api = urls.server === server ? urls.api : `${server.replace(/\/+$/, '')}${new URL(urls.api).pathname}`;
  const cleanNetworks = networks.split(/[\s,]+/).filter(Boolean).join(',');
  const local = /localhost|127\.0\.0\.1/.test(server);

  return (
    <div className="space-y-4">
      <div className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-xs text-amber-800 dark:text-amber-300">
        <p className="font-semibold">Token for &ldquo;{agentName}&rdquo;, shown only once</p>
        <p className="mt-1 break-all font-mono text-[11px]">{token}</p>
        <p className="mt-1">It is already in the commands below. If you lose it, use &ldquo;New token&rdquo; on the agent.</p>
      </div>

      <div className="grid gap-3 sm:grid-cols-2">
        <label className="space-y-1 text-xs">
          <span className="font-medium text-foreground">IronWatch address the DC can reach</span>
          <input id="agent-server-url" value={server} onChange={(e) => setServer(e.target.value)} className="form-input font-mono text-xs" />
          {local && <span className="block text-amber-600 dark:text-amber-400">This is your own computer. Use IronWatch&apos;s public address (e.g. https://ironwatch.webyne.com) so the DC can reach it.</span>}
        </label>
        <label className="space-y-1 text-xs">
          <span className="font-medium text-foreground">BMC networks in this DC</span>
          <input id="agent-networks" value={networks} onChange={(e) => setNetworks(e.target.value)} className="form-input font-mono text-xs" placeholder="10.12.12.0/24,10.11.12.0/24" />
          <span className="block text-muted-foreground">The agent only connects inside these networks.</span>
        </label>
      </div>
      <label className="flex items-center gap-2 text-xs text-muted-foreground">
        <input id="agent-private-ca" type="checkbox" checked={privateCa} onChange={(e) => setPrivateCa(e.target.checked)} />
        IronWatch uses a self-signed or private-CA HTTPS certificate (the agent will trust that certificate file, and still check it)
      </label>

      <div>
        <div className="mb-2 flex rounded-lg border border-border p-0.5 text-xs" role="tablist" aria-label="Install on">
          {(
            [
              ['linux', 'Linux (systemd)'],
              ['docker', 'Docker'],
              ['windows', 'Windows'],
            ] as const
          ).map(([k, label]) => (
            <button
              key={k}
              role="tab"
              aria-selected={platform === k}
              onClick={() => setPlatform(k)}
              className={`flex-1 rounded-md px-3 py-1.5 font-medium transition-colors ${platform === k ? 'bg-primary text-primary-foreground' : 'text-muted-foreground hover:text-foreground'}`}
            >
              {label}
            </button>
          ))}
        </div>
        <CopyBlock label="install commands" text={installCommand(platform, { server: server.replace(/\/+$/, ''), api, token, networks: cleanNetworks, privateCa })} />
        <p className="mt-2 text-xs text-muted-foreground">
          Run this on any machine in the DC that can reach the BMCs: a small VM, a jump host or a spare server. It only makes an outgoing HTTPS
          connection, so you do not need a VPN, port forwarding or firewall change.
        </p>
      </div>
    </div>
  );
}

function AgentDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const create = useCreateAgent();
  const [name, setName] = useState('');
  const [location, setLocation] = useState('');
  const [created, setCreated] = useState<{ name: string; token: string } | null>(null);

  useEffect(() => {
    if (!open) {
      setName('');
      setLocation('');
      setCreated(null);
    }
  }, [open]);

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return;
    create.mutate(
      { name: name.trim(), ...(location.trim() && { location: location.trim() }) },
      { onSuccess: (a) => setCreated({ name: a.name, token: a.token }) },
    );
  };

  return (
    <Dialog.Root open={open} onOpenChange={(o) => !o && onClose()}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-40 bg-background/60 backdrop-blur-sm" />
        <Dialog.Content className="fixed left-1/2 top-1/2 z-50 max-h-[90vh] w-[calc(100%-2rem)] max-w-2xl -translate-x-1/2 -translate-y-1/2 overflow-y-auto rounded-xl border border-border bg-card p-6 shadow-xl">
          <div className="mb-4 flex items-start justify-between gap-4">
            <div>
              <Dialog.Title className="text-lg font-semibold text-foreground">{created ? 'Install the agent' : 'Add a DC agent'}</Dialog.Title>
              <Dialog.Description className="text-xs text-muted-foreground">
                {created ? 'Copy these commands to a machine inside the data center.' : 'One agent per data center or BMC network, e.g. Yotta NM1 Mumbai or CtrlS Noida.'}
              </Dialog.Description>
            </div>
            <Dialog.Close className="rounded-md p-1 text-muted-foreground hover:text-foreground" aria-label="Close">
              <X className="h-4 w-4" />
            </Dialog.Close>
          </div>

          {created ? (
            <>
              <InstallPanel agentName={created.name} token={created.token} />
              <div className="mt-5 flex justify-end">
                <button onClick={onClose} className="rounded-lg bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90">
                  Done
                </button>
              </div>
            </>
          ) : (
            <form onSubmit={submit} className="space-y-4">
              <label className="block space-y-1 text-sm">
                <span className="font-medium text-foreground">Name</span>
                <input id="agent-name" autoFocus value={name} onChange={(e) => setName(e.target.value)} maxLength={100} placeholder="Yotta NM1 Mumbai" className="form-input" />
              </label>
              <label className="block space-y-1 text-sm">
                <span className="font-medium text-foreground">
                  Location <span className="font-normal text-muted-foreground">(optional)</span>
                </span>
                <input id="agent-location" value={location} onChange={(e) => setLocation(e.target.value)} maxLength={200} placeholder="Rack B-14, cage 3" className="form-input" />
              </label>
              <div className="flex justify-end gap-2">
                <button type="button" onClick={onClose} className="rounded-lg border border-border px-4 py-2 text-sm text-muted-foreground hover:text-foreground">
                  Cancel
                </button>
                <button type="submit" disabled={!name.trim() || create.isPending} className="inline-flex items-center gap-2 rounded-lg bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50">
                  {create.isPending && <Loader2 className="h-4 w-4 animate-spin" />}
                  Add agent
                </button>
              </div>
            </form>
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function TokenDialog({ agent, token, onClose }: { agent: DcAgent | null; token: string | null; onClose: () => void }) {
  return (
    <Dialog.Root open={!!agent && !!token} onOpenChange={(o) => !o && onClose()}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-40 bg-background/60 backdrop-blur-sm" />
        <Dialog.Content className="fixed left-1/2 top-1/2 z-50 max-h-[90vh] w-[calc(100%-2rem)] max-w-2xl -translate-x-1/2 -translate-y-1/2 overflow-y-auto rounded-xl border border-border bg-card p-6 shadow-xl">
          <div className="mb-4 flex items-start justify-between gap-4">
            <div>
              <Dialog.Title className="text-lg font-semibold text-foreground">New token for {agent?.name}</Dialog.Title>
              <Dialog.Description className="text-xs text-muted-foreground">The old token no longer works. Reinstall or restart the agent with these commands.</Dialog.Description>
            </div>
            <Dialog.Close className="rounded-md p-1 text-muted-foreground hover:text-foreground" aria-label="Close">
              <X className="h-4 w-4" />
            </Dialog.Close>
          </div>
          {agent && token && <InstallPanel agentName={agent.name} token={token} />}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function AgentRow({ agent, onRotate, onDelete }: { agent: DcAgent; onRotate: () => void; onDelete: () => void }) {
  return (
    <div className="flex flex-col gap-3 border-b border-border p-4 last:border-b-0 lg:flex-row lg:items-center">
      <div className="flex min-w-0 flex-1 items-start gap-3">
        <span
          className={`mt-1.5 h-2.5 w-2.5 shrink-0 rounded-full ${agent.online ? 'bg-emerald-500 shadow-[0_0_0_3px] shadow-emerald-500/20' : 'bg-muted-foreground/40'}`}
          aria-label={agent.online ? 'Online' : 'Offline'}
        />
        <div className="min-w-0">
          <div className="flex flex-wrap items-baseline gap-x-2">
            <span className="font-medium text-foreground">{agent.name}</span>
            {agent.location && <span className="text-xs text-muted-foreground">{agent.location}</span>}
          </div>
          <p className="text-xs text-muted-foreground">
            {agent.online
              ? `Connected ${agent.connectedSince ? formatDistanceToNow(new Date(agent.connectedSince), { addSuffix: true }) : ''}`
              : agent.lastSeenAt
                ? `Offline, last seen ${formatDistanceToNow(new Date(agent.lastSeenAt), { addSuffix: true })}`
                : 'Never connected. Install it in the DC.'}
            {agent.hostname && ` · ${agent.hostname}`}
            {agent.remoteIp && ` · from ${agent.remoteIp}`}
            {agent.version && ` · v${agent.version}`}
          </p>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-1.5 lg:w-72">
        {agent.allowedNetworks.length ? (
          agent.allowedNetworks.map((n) => (
            <span key={n} className="inline-flex items-center gap-1 rounded-md border border-border bg-muted/40 px-1.5 py-0.5 font-mono text-[11px] text-foreground">
              <Network className="h-3 w-3 text-muted-foreground" />
              {n}
            </span>
          ))
        ) : (
          <span className="text-xs text-muted-foreground">Networks appear once it connects</span>
        )}
      </div>

      <div className="w-24 text-sm tabular-nums text-muted-foreground">
        {agent.assetCount} server{agent.assetCount === 1 ? '' : 's'}
      </div>

      <div className="flex gap-1.5">
        <button onClick={onRotate} className="inline-flex items-center gap-1.5 rounded-lg border border-border px-2.5 py-1.5 text-xs text-muted-foreground hover:text-foreground" title="Issue a new token and show install commands">
          <KeyRound className="h-3.5 w-3.5" /> New token
        </button>
        <button onClick={onDelete} className="rounded-lg border border-border p-1.5 text-muted-foreground hover:border-red-500/50 hover:text-red-500" aria-label={`Delete ${agent.name}`}>
          <Trash2 className="h-3.5 w-3.5" />
        </button>
      </div>
    </div>
  );
}

export default function AgentsPage() {
  const { data: agents, isLoading } = useAgents();
  const rotate = useRotateAgentToken();
  const remove = useDeleteAgent();
  const [adding, setAdding] = useState(false);
  const [rotated, setRotated] = useState<{ agent: DcAgent; token: string } | null>(null);

  if (isLoading || !agents) return <PageLoader label="Loading DC agents..." />;
  const online = agents.filter((a) => a.online).length;

  const doRotate = (agent: DcAgent) => {
    if (!confirm(`Issue a new token for "${agent.name}"? The running agent disconnects until you restart it with the new token.`)) return;
    rotate.mutate(agent.id, { onSuccess: (r) => setRotated({ agent, token: r.token }) });
  };
  const doDelete = (agent: DcAgent) => {
    const extra = agent.assetCount ? ` Its ${agent.assetCount} server(s) will be reached directly, which fails for private BMC addresses.` : '';
    if (!confirm(`Delete agent "${agent.name}"?${extra}`)) return;
    remove.mutate(agent.id, { onSuccess: () => toast.success(`${agent.name} deleted`) });
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="max-w-2xl">
          <h1 className="text-2xl font-bold text-foreground">DC Agents</h1>
          <p className="text-sm text-muted-foreground">
            Reach iDRAC, iLO and other BMCs on private data-center networks (10.x, 172.16.x, 192.168.x) from anywhere. Run one small agent in each DC.
            It connects out to IronWatch, so the DC needs no VPN and no open ports.
          </p>
        </div>
        <button onClick={() => setAdding(true)} className="inline-flex items-center gap-2 rounded-lg bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90">
          <Plus className="h-4 w-4" /> Add agent
        </button>
      </div>

      {agents.length === 0 ? (
        <div className="rounded-xl border border-dashed border-border bg-card p-8">
          <div className="mx-auto max-w-xl space-y-4 text-sm text-muted-foreground">
            <div className="flex items-center gap-3 text-foreground">
              <RadioTower className="h-6 w-6 text-primary" />
              <span className="text-base font-semibold">No DC agents yet</span>
            </div>
            <ol className="list-decimal space-y-1.5 pl-5">
              <li>Add an agent for a data center, e.g. &ldquo;Yotta NM1 Mumbai&rdquo;.</li>
              <li>Run the install command on a machine in that DC that can reach the BMC network.</li>
              <li>When you add a server, choose that agent under &ldquo;Reached via&rdquo;. Power, KVM, sensors and hardware inventory then work from anywhere.</li>
            </ol>
            <button onClick={() => setAdding(true)} className="inline-flex items-center gap-2 rounded-lg bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90">
              <Plus className="h-4 w-4" /> Add your first agent
            </button>
          </div>
        </div>
      ) : (
        <div className="rounded-xl border border-border bg-card">
          <div className="flex items-center justify-between border-b border-border px-4 py-3 text-xs text-muted-foreground">
            <span>
              <span className="font-semibold text-foreground">{online}</span> of {agents.length} online
            </span>
            <span className="hidden lg:block">Refreshes every 15 s</span>
          </div>
          {agents.map((a) => (
            <AgentRow key={a.id} agent={a} onRotate={() => doRotate(a)} onDelete={() => doDelete(a)} />
          ))}
        </div>
      )}

      <p className="text-xs text-muted-foreground">
        Through an agent: Redfish power control, sensors, hardware inventory, BMC login history and the KVM console. IPMI-over-LAN (UDP), network discovery,
        virtual media and firmware upload still need a direct route to the BMC.
      </p>

      <AgentDialog open={adding} onClose={() => setAdding(false)} />
      <TokenDialog agent={rotated?.agent ?? null} token={rotated?.token ?? null} onClose={() => setRotated(null)} />
    </div>
  );
}
