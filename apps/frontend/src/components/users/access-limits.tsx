'use client';

import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import * as Dialog from '@radix-ui/react-dialog';
import { AxiosError } from 'axios';
import { toast } from 'sonner';
import { Loader2, Lock, Plus, Trash2, X } from 'lucide-react';
import { api, apiGet, apiPost } from '@/lib/api';

interface Policy {
  id: string;
  scopeType: string;
  scopeValues: string[];
  actions: string[];
  note: string | null;
}

const SCOPES = [
  { key: 'datacenter', label: 'Data center', hint: 'e.g. WDC-80' },
  { key: 'rack', label: 'Rack', hint: 'e.g. B-14 or WDC-80/B-14' },
  { key: 'tag', label: 'Tag', hint: 'e.g. Production' },
  { key: 'customer', label: 'Customer', hint: 'choose a customer' },
  { key: 'all', label: 'All servers', hint: 'only limits the actions' },
] as const;
const ACTIONS = [
  { key: 'hardware', label: 'See hardware' },
  { key: 'power', label: 'Power on/off, restart' },
  { key: 'kvm', label: 'Console' },
];

const errText = (e: unknown) => {
  const m = e instanceof AxiosError ? (e.response?.data as { message?: string | string[] } | undefined)?.message ?? e.message : String(e);
  return Array.isArray(m) ? m.join(', ') : m;
};

/**
 * "Ramesh may only restart Rack B servers": limits for a Member or Viewer. With no rules they keep full
 * access for their role; with rules they see and act only on matching servers.
 */
export function AccessLimitsDialog({ user, onClose }: { user: { userId?: string; groupId?: string; email: string; role: string } | null; onClose: () => void }) {
  // A person or a whole group
  const target = user?.groupId ? { groupId: user.groupId } : { userId: user?.userId };
  const qc = useQueryClient();
  const open = !!user;
  const { data: rules } = useQuery({
    queryKey: ['access-policies', user?.userId ?? user?.groupId],
    queryFn: () => apiGet<Policy[]>('/access-policies', target),
    enabled: open,
  });
  const { data: customers } = useQuery({ queryKey: ['customers'], queryFn: () => apiGet<Array<{ id: string; name: string }>>('/customers'), enabled: open });
  const [scope, setScope] = useState<string>('rack');
  const [values, setValues] = useState('');
  const [customerId, setCustomerId] = useState('');
  const [actions, setActions] = useState<string[]>(['hardware']);
  const refresh = () => qc.invalidateQueries({ queryKey: ['access-policies', user?.userId ?? user?.groupId] });

  const add = useMutation({
    mutationFn: () =>
      apiPost('/access-policies', {
        ...target,
        scopeType: scope,
        scopeValues: scope === 'customer' ? [customerId] : scope === 'all' ? [] : values.split(',').map((v) => v.trim()).filter(Boolean),
        actions: ['view', ...actions],
      }),
    onSuccess: () => {
      refresh();
      setValues('');
      toast.success('Access rule added');
    },
    onError: (e) => toast.error(errText(e)),
  });
  const remove = useMutation({
    mutationFn: (id: string) => api.delete(`/access-policies/${id}`),
    onSuccess: refresh,
  });

  const describe = (p: Policy) => {
    // Added by IronWatch when the last rule was removed, so limited access does not turn into full access
    if (p.scopeType === 'none') return 'No servers (the last rule was removed; delete this to give access to every server)';
    const where =
      p.scopeType === 'all'
        ? 'all servers'
        : p.scopeType === 'customer'
          ? `servers of ${p.scopeValues.map((v) => customers?.find((c) => c.id === v)?.name ?? v).join(', ')}`
          : `${p.scopeType} ${p.scopeValues.join(', ')}`;
    const what = p.actions.filter((a) => a !== 'view');
    return `${where}: view${what.length ? `, ${what.join(', ')}` : ''}`;
  };

  return (
    <Dialog.Root open={open} onOpenChange={(o) => !o && onClose()}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-background/70 backdrop-blur-sm" />
        <Dialog.Content className="fixed left-1/2 top-1/2 z-50 max-h-[88vh] w-[calc(100%-2rem)] max-w-xl -translate-x-1/2 -translate-y-1/2 overflow-y-auto rounded-2xl border border-border bg-popover p-6 shadow-2xl">
          <div className="mb-1 flex items-center justify-between">
            <Dialog.Title className="flex items-center gap-2 text-lg font-semibold">
              <Lock className="h-5 w-5 text-primary" /> Access limits
            </Dialog.Title>
            <Dialog.Close className="rounded-md p-1 text-muted-foreground hover:bg-accent" aria-label="Close">
              <X className="h-4 w-4" />
            </Dialog.Close>
          </div>
          <Dialog.Description className="text-sm text-muted-foreground">
            {user?.email} ({user?.role.toLowerCase()}). Without rules they can use every server their role allows. With rules, only matching servers and
            actions. Viewers can never power or open consoles.
          </Dialog.Description>

          <ul className="mt-4 space-y-2">
            {(rules ?? []).length === 0 && <li className="rounded-lg border border-dashed border-border p-3 text-sm text-muted-foreground">No limits: full access for their role.</li>}
            {(rules ?? []).map((p) => (
              <li key={p.id} className="flex items-center gap-3 rounded-lg border border-border p-3 text-sm">
                <span className="flex-1">{describe(p)}</span>
                <button onClick={() => remove.mutate(p.id)} className="rounded p-1 text-muted-foreground hover:text-red-400" aria-label="Remove rule">
                  <Trash2 className="h-4 w-4" />
                </button>
              </li>
            ))}
          </ul>

          <div className="mt-5 space-y-3 rounded-xl border border-border p-4">
            <p className="text-sm font-medium">Add a rule</p>
            <div className="flex flex-wrap gap-2">
              {SCOPES.map((s) => (
                <button key={s.key} onClick={() => setScope(s.key)} className={`rounded-lg border px-3 py-1.5 text-xs ${scope === s.key ? 'border-primary bg-primary/10 text-foreground' : 'border-border text-muted-foreground'}`}>
                  {s.label}
                </button>
              ))}
            </div>
            {scope === 'customer' ? (
              <select id="limit-customer" value={customerId} onChange={(e) => setCustomerId(e.target.value)} className="w-full rounded-lg border border-border bg-background px-3 py-2 text-sm">
                <option value="">Choose a customer…</option>
                {customers?.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
            ) : scope !== 'all' ? (
              <input
                id="limit-values"
                value={values}
                onChange={(e) => setValues(e.target.value)}
                placeholder={`${SCOPES.find((s) => s.key === scope)?.hint}; several separated by commas`}
                className="w-full rounded-lg border border-border bg-background px-3 py-2 text-sm"
              />
            ) : null}
            <div className="flex flex-wrap gap-3 text-sm">
              {ACTIONS.map((a) => (
                <label key={a.key} htmlFor={`act-${a.key}`} className="flex items-center gap-2">
                  <input id={`act-${a.key}`} type="checkbox" checked={actions.includes(a.key)} onChange={() => setActions(actions.includes(a.key) ? actions.filter((x) => x !== a.key) : [...actions, a.key])} className="accent-primary" />
                  {a.label}
                </label>
              ))}
            </div>
            <button
              onClick={() => add.mutate()}
              disabled={add.isPending || (scope === 'customer' ? !customerId : scope !== 'all' && !values.trim())}
              className="inline-flex items-center gap-2 rounded-lg bg-primary px-3 py-2 text-sm font-semibold text-primary-foreground disabled:opacity-50"
            >
              {add.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Plus className="h-4 w-4" />} Add rule
            </button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
