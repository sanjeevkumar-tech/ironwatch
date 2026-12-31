'use client';

import { useEffect, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { addHours, format } from 'date-fns';
import { Loader2, X } from 'lucide-react';
import { toast } from 'sonner';
import { apiPost } from '@/lib/api';

export interface MaintenancePreset {
  scopeType: string;
  scopeValues: string[];
  /** What the preset covers, in words ("Test", "3 servers") */
  label: string;
}

const DURATIONS = [1, 2, 4, 8, 24];
const SCOPES = [
  { value: 'all', label: 'All servers', hint: '' },
  { value: 'datacenter', label: 'Data center', hint: 'e.g. WDC-80' },
  { value: 'rack', label: 'Rack', hint: 'data center/rack, e.g. WDC-80/B-14' },
  { value: 'tag', label: 'Tag', hint: 'e.g. gpu' },
];
const inputCls = 'w-full rounded-lg border border-border bg-background px-3 py-2 text-sm focus:border-primary focus:outline-none focus:ring-1 focus:ring-primary';
const local = (d: Date) => format(d, "yyyy-MM-dd'T'HH:mm");

/** Plan work: alerts for the chosen servers are paused until the window ends. */
export function MaintenanceDialog({
  open,
  onOpenChange,
  preset,
  defaultTitle = '',
  defaultHours = 2,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  preset?: MaintenancePreset;
  /** Filled in when the dialog opens, e.g. for servers that are already down */
  defaultTitle?: string;
  defaultHours?: number;
}) {
  const qc = useQueryClient();
  const [title, setTitle] = useState('');
  const [notes, setNotes] = useState('');
  const [startNow, setStartNow] = useState(true);
  const [start, setStart] = useState(local(addHours(new Date(), 1)));
  const [hours, setHours] = useState<number | 'custom'>(2);
  const [end, setEnd] = useState(local(addHours(new Date(), 3)));
  const [scopeType, setScopeType] = useState('datacenter');
  const [values, setValues] = useState('');

  useEffect(() => {
    if (!open) return;
    setTitle(defaultTitle);
    setNotes('');
    setStartNow(true);
    setStart(local(addHours(new Date(), 1)));
    setHours(defaultHours);
    setEnd(local(addHours(new Date(), defaultHours + 1)));
    setScopeType('datacenter');
    setValues('');
  }, [open, defaultTitle, defaultHours]);

  const startsAt = startNow ? new Date() : new Date(start);
  const endsAt = hours === 'custom' ? new Date(end) : addHours(startsAt, hours);
  const list = values.split(',').map((v) => v.trim()).filter(Boolean);

  const save = useMutation({
    mutationFn: () =>
      apiPost('/maintenance', {
        title,
        notes: notes || undefined,
        ...(!startNow && { startsAt: startsAt.toISOString() }),
        endsAt: endsAt.toISOString(),
        scopeType: preset?.scopeType ?? scopeType,
        scopeValues: preset?.scopeValues ?? (scopeType === 'all' ? [] : list),
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['maintenance'] });
      toast.success(startNow ? `Alerts paused until ${format(endsAt, 'd MMM, HH:mm')}` : `Maintenance planned for ${format(startsAt, 'd MMM, HH:mm')}`);
      onOpenChange(false);
    },
  });

  const valid = title.trim().length >= 2 && endsAt > startsAt && endsAt > new Date() && (preset || scopeType === 'all' || list.length > 0);

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-background/60 backdrop-blur-sm" />
        <Dialog.Content className="fixed left-1/2 top-1/2 z-50 max-h-[90vh] w-[calc(100%-2rem)] max-w-lg -translate-x-1/2 -translate-y-1/2 overflow-y-auto rounded-xl border border-border bg-card p-6 shadow-xl">
          <div className="mb-4 flex items-start justify-between gap-4">
            <div>
              <Dialog.Title className="text-lg font-semibold text-foreground">Plan maintenance</Dialog.Title>
              <Dialog.Description className="text-xs text-muted-foreground">
                No alerts are raised or sent for these servers during the window. If a problem is still there when it ends, the alert fires as usual.
              </Dialog.Description>
            </div>
            <Dialog.Close className="rounded-md p-1 text-muted-foreground hover:bg-accent" aria-label="Close">
              <X className="h-4 w-4" />
            </Dialog.Close>
          </div>

          <form
            className="space-y-4"
            onSubmit={(e) => {
              e.preventDefault();
              if (valid) save.mutate();
            }}
          >
            <label htmlFor="mw-title" className="block space-y-1 text-sm">
              <span className="font-medium text-foreground">What is being done</span>
              <input id="mw-title" value={title} onChange={(e) => setTitle(e.target.value)} placeholder="RAM upgrade, BIOS update, rack move…" maxLength={120} className={inputCls} autoFocus />
            </label>

            {preset ? (
              <p className="rounded-lg border border-border bg-muted/40 px-3 py-2 text-sm">
                <span className="text-muted-foreground">Servers: </span>
                <span className="font-medium text-foreground">{preset.label}</span>
              </p>
            ) : (
              <div className="space-y-2 text-sm">
                <span className="font-medium text-foreground">Which servers</span>
                <div className="flex flex-wrap gap-1.5">
                  {SCOPES.map((s) => (
                    <button
                      type="button"
                      key={s.value}
                      onClick={() => setScopeType(s.value)}
                      className={`rounded-md px-2.5 py-1 text-xs font-medium ${scopeType === s.value ? 'bg-primary text-primary-foreground' : 'border border-border text-muted-foreground hover:bg-accent'}`}
                    >
                      {s.label}
                    </button>
                  ))}
                </div>
                {scopeType !== 'all' && (
                  <input
                    id="mw-scope"
                    aria-label={SCOPES.find((s) => s.value === scopeType)?.label}
                    value={values}
                    onChange={(e) => setValues(e.target.value)}
                    placeholder={`${SCOPES.find((s) => s.value === scopeType)?.hint} (several: separate with commas)`}
                    className={inputCls}
                  />
                )}
                <p className="text-xs text-muted-foreground">For particular servers, select them on the Assets page or open a server and use its Maintenance button.</p>
              </div>
            )}

            <div className="space-y-2 text-sm">
              <span className="font-medium text-foreground">When</span>
              <div className="flex flex-wrap items-center gap-3">
                <label className="flex items-center gap-1.5">
                  <input type="radio" name="mw-start" checked={startNow} onChange={() => setStartNow(true)} /> Now
                </label>
                <label className="flex items-center gap-1.5">
                  <input type="radio" name="mw-start" checked={!startNow} onChange={() => setStartNow(false)} /> Later
                </label>
                {!startNow && <input id="mw-start" type="datetime-local" value={start} onChange={(e) => setStart(e.target.value)} className={`${inputCls} w-auto`} />}
              </div>
              <div className="flex flex-wrap gap-1.5">
                {DURATIONS.map((h) => (
                  <button
                    type="button"
                    key={h}
                    onClick={() => setHours(h)}
                    className={`rounded-md px-2.5 py-1 text-xs font-medium ${hours === h ? 'bg-primary text-primary-foreground' : 'border border-border text-muted-foreground hover:bg-accent'}`}
                  >
                    {h} h
                  </button>
                ))}
                <button
                  type="button"
                  onClick={() => setHours('custom')}
                  className={`rounded-md px-2.5 py-1 text-xs font-medium ${hours === 'custom' ? 'bg-primary text-primary-foreground' : 'border border-border text-muted-foreground hover:bg-accent'}`}
                >
                  Until…
                </button>
              </div>
              {hours === 'custom' && <input id="mw-end" type="datetime-local" value={end} onChange={(e) => setEnd(e.target.value)} className={`${inputCls} w-auto`} />}
              <p className="text-xs text-muted-foreground tabular-nums">
                {Number.isNaN(endsAt.getTime()) || endsAt <= startsAt ? 'The end must be after the start' : `${format(startsAt, 'EEE d MMM, HH:mm')} → ${format(endsAt, 'EEE d MMM, HH:mm')}`}
              </p>
            </div>

            <label htmlFor="mw-notes" className="block space-y-1 text-sm">
              <span className="font-medium text-foreground">Notes (optional)</span>
              <textarea id="mw-notes" value={notes} onChange={(e) => setNotes(e.target.value)} rows={2} maxLength={1000} placeholder="Ticket number, who is on site…" className={inputCls} />
            </label>

            <div className="flex justify-end gap-2 pt-1">
              <Dialog.Close className="rounded-lg border border-border px-4 py-2 text-sm hover:bg-accent">Cancel</Dialog.Close>
              <button type="submit" disabled={!valid || save.isPending} className="flex items-center gap-2 rounded-lg bg-primary px-4 py-2 text-sm font-medium text-primary-foreground disabled:opacity-50">
                {save.isPending && <Loader2 className="h-4 w-4 animate-spin" />}
                {startNow ? 'Pause alerts now' : 'Plan maintenance'}
              </button>
            </div>
          </form>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
