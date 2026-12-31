'use client';

import { useState, useCallback, useEffect } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { useForm, type UseFormReturn } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { z } from 'zod';
import { toast } from 'sonner';
import { useAssets, useCreateAsset, useDeleteAsset, type AssetStatus, type AssetType, type AssetFilters } from '@/hooks/use-assets';
import { useAgents, suggestAgent, isPrivateIpv4 } from '@/hooks/use-agents';
import { StatusBadge } from '@/components/ui/status-badge';
import { AssetTypeIcon, assetTypeLabel } from '@/components/assets/asset-type-icon';
import { cn } from '@/lib/utils';
import { DataCenterLoader } from '@/components/ui/data-center-loader';
import { ImportAssetsDialog } from '@/components/assets/import-assets-dialog';
import { BulkEditDialog } from '@/components/assets/bulk-edit-dialog';
import { MaintenanceDialog } from '@/components/maintenance/maintenance-dialog';
import { LongDownAction, LongDownBanner, useLongDown, type LongDownServer } from '@/components/maintenance/long-down';
import { AddDeviceWizard } from '@/components/assets/add-device-wizard';
import { EmptyState } from '@/components/ui/empty-state';
import * as Dialog from '@radix-ui/react-dialog';
import * as Select from '@radix-ui/react-select';
import { formatDistanceToNow } from 'date-fns';
import {
  Search,
  Plus,
  Server,
  Trash2,
  ChevronLeft,
  ChevronRight,
  ChevronDown,
  X,
  Check,
  Loader2,
  FileSpreadsheet,
  Pencil,
  Wrench,
} from 'lucide-react';

const ASSET_STATUSES: AssetStatus[] = ['ONLINE', 'OFFLINE', 'DEGRADED', 'CRITICAL', 'MAINTENANCE', 'UNKNOWN'];
const DEVICE_GROUPS: Array<['' | NonNullable<AssetFilters['category']>, string]> = [
  ['', 'All devices'],
  ['servers', 'Servers'],
  ['blades', 'Blade chassis'],
  ['network', 'Network'],
  ['power', 'Power'],
  ['storage', 'Storage'],
];

const ASSET_TYPES: AssetType[] = ['SERVER', 'BMC', 'OPENBMC', 'IDRAC', 'ILO', 'VMWARE_HOST', 'PROXMOX_NODE', 'STORAGE', 'SWITCH', 'PDU', 'UPS', 'BLADE_CHASSIS', 'UNKNOWN'];

const HOST_HINT = 'Enter only the IP address or host name, e.g. 10.12.14.4 (no https:// or port)';
/** IPv4/IPv6 address or DNS name, the same rule the API applies. */
function isHostOrIp(v: string): boolean {
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(v)) return v.split('.').every((o) => Number(o) <= 255);
  if (v.includes(':')) return /^[0-9a-fA-F:.]+$/.test(v);
  if (/^[\d.]+$/.test(v)) return false;
  return v.length <= 253 && v.split('.').every((l) => /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/.test(l));
}

const addAssetSchema = z.object({
  hostname: z.string().min(1, 'Hostname is required'),
  ipAddress: z.string().trim().min(1, 'IP address is required').refine(isHostOrIp, HOST_HINT),
  ipmiAddress: z.string().trim().optional().refine((v) => !v || isHostOrIp(v), HOST_HINT),
  agentId: z.string().optional(),
  type: z.enum(['SERVER', 'BMC', 'OPENBMC', 'IDRAC', 'ILO', 'VMWARE_HOST', 'PROXMOX_NODE', 'STORAGE', 'SWITCH', 'PDU', 'UPS', 'BLADE_CHASSIS', 'UNKNOWN']),
  vendor: z.string().optional(),
  model: z.string().optional(),
  datacenter: z.string().optional(),
});

type AddAssetFormData = z.infer<typeof addAssetSchema>;

/** Which DC agent reaches the BMC; suggested from the agents' networks as the address is typed. */
function ReachedViaField({ form }: { form: UseFormReturn<AddAssetFormData> }) {
  const { data: agents } = useAgents();
  const [picked, setPicked] = useState(false);
  const bmc = form.watch('ipmiAddress') || form.watch('ipAddress');
  const agentId = form.watch('agentId') ?? '';
  const suggested = suggestAgent(agents, bmc);

  useEffect(() => {
    if (!picked && suggested && suggested.id !== agentId) form.setValue('agentId', suggested.id);
  }, [picked, suggested, agentId, form]);

  const needsAgent = !agentId && isPrivateIpv4(bmc);
  return (
    <FormField label="Reached via">
      <select
        {...form.register('agentId', { onChange: () => setPicked(true) })}
        className="form-input"
      >
        <option value="">Directly from IronWatch</option>
        {agents?.map((a) => (
          <option key={a.id} value={a.id}>
            {a.name}
            {a.online ? '' : ' (offline)'}
            {a.allowedNetworks.length ? ` · ${a.allowedNetworks.join(', ')}` : ''}
          </option>
        ))}
      </select>
      {suggested && agentId === suggested.id && !picked && (
        <p className="mt-1 text-xs text-muted-foreground">Chosen because {bmc} is in {suggested.name}&apos;s networks.</p>
      )}
      {needsAgent && (
        <p className="mt-1 text-xs text-amber-600 dark:text-amber-400">
          {bmc} is a private address. Unless IronWatch runs inside that network, pick the DC agent for it
          {agents?.length ? '' : ' (add one under DC Agents first)'}.
        </p>
      )}
    </FormField>
  );
}

export default function AssetsPage() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const [search, setSearch] = useState(searchParams.get('search') ?? '');
  const [statusFilter, setStatusFilter] = useState<AssetStatus | ''>(
    (searchParams.get('status') as AssetStatus) || '',
  );
  const [typeFilter, setTypeFilter] = useState<AssetType | ''>('');
  const [category, setCategory] = useState<AssetFilters['category'] | ''>((searchParams.get('category') as AssetFilters['category']) || '');
  const [datacenterFilter, setDatacenterFilter] = useState('');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(20);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [addOpen, setAddOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [bulkEditOpen, setBulkEditOpen] = useState(false);
  const [maintenanceOpen, setMaintenanceOpen] = useState(false);
  /** Servers down 2+ hours that the Maintenance dialog is open for */
  const [downPlan, setDownPlan] = useState<{ ids: string[]; label: string } | null>(null);
  const longDown = useLongDown();
  const downById = new Map((longDown.data ?? []).map((s) => [s.id, s]));
  const planFor = (servers: LongDownServer[]) =>
    setDownPlan({ ids: servers.map((s) => s.id), label: servers.length === 1 ? servers[0].hostname : `${servers.length} servers down for over 2 hours` });

  const filters: AssetFilters = {
    page,
    limit: pageSize,
    ...(search && { search }),
    ...(statusFilter && { status: statusFilter }),
    ...(typeFilter && { type: typeFilter }),
    ...(category && { category }),
    ...(datacenterFilter && { datacenter: datacenterFilter }),
  };

  const { data, isLoading, isError, refetch } = useAssets(filters);
  const deleteAsset = useDeleteAsset();

  const assets = data?.items ?? [];
  const totalPages = data?.totalPages ?? 1;

  const handleDelete = async (id: string, hostname: string) => {
    if (!confirm(`Delete asset "${hostname}"? This action cannot be undone.`)) return;
    try {
      await deleteAsset.mutateAsync(id);
      toast.success('Asset deleted');
      setSelectedIds((prev) => { const next = new Set(prev); next.delete(id); return next; });
    } catch {
      toast.error('Failed to delete asset');
    }
  };

  const handleBulkDelete = async () => {
    if (!confirm(`Delete ${selectedIds.size} selected assets?`)) return;
    const ids = Array.from(selectedIds);
    let failed = 0;
    for (const id of ids) {
      try { await deleteAsset.mutateAsync(id); } catch { failed++; }
    }
    setSelectedIds(new Set());
    if (failed === 0) toast.success(`Deleted ${ids.length} assets`);
    else toast.error(`Failed to delete ${failed} assets`);
  };

  const toggleSelect = useCallback((id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const allSelected = assets.length > 0 && assets.every((a) => selectedIds.has(a.id));
  const toggleAll = () => {
    if (allSelected) setSelectedIds(new Set());
    else setSelectedIds(new Set(assets.map((a) => a.id)));
  };

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold text-foreground">Assets</h1>
          <p className="text-sm text-muted-foreground">
            {data?.total ?? 0} total assets
          </p>
        </div>
        <div className="flex items-center gap-2">
        <button
          onClick={() => setImportOpen(true)}
          className="flex items-center gap-2 rounded-lg border border-border px-4 py-2 text-sm font-medium text-foreground hover:bg-accent transition-colors"
        >
          <FileSpreadsheet className="h-4 w-4" />
          <span className="hidden sm:inline">Import from Excel</span>
          <span className="sm:hidden">Import</span>
        </button>
        <ImportAssetsDialog open={importOpen} onOpenChange={setImportOpen} />
        <button
          onClick={() => setAddOpen(true)}
          className="flex items-center gap-2 rounded-lg bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90 transition-opacity"
        >
          <Plus className="h-4 w-4" />
          Add device
        </button>
        <AddDeviceWizard open={addOpen} onOpenChange={setAddOpen} />
        </div>
      </div>

      {/* Device groups, as in the Devices menu */}
      <div className="flex flex-wrap gap-1 rounded-lg border border-border bg-card p-1" role="tablist" aria-label="Device group">
        {DEVICE_GROUPS.map(([k, label]) => (
          <button
            key={k || 'all'}
            role="tab"
            aria-selected={category === k}
            onClick={() => { setCategory(k); setTypeFilter(''); setPage(1); router.replace(k ? `/assets?category=${k}` : '/assets', { scroll: false }); }}
            className={cn('rounded-md px-3 py-1.5 text-sm transition-colors', category === k ? 'bg-primary/15 font-medium text-foreground' : 'text-muted-foreground hover:text-foreground')}
          >
            {label}
          </button>
        ))}
      </div>

      {/* Filters */}
      <div className="flex flex-wrap items-center gap-3">
        <div className="relative flex-1 min-w-[200px]">
          <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
          <input
            value={search}
            onChange={(e) => { setSearch(e.target.value); setPage(1); }}
            placeholder="Search by hostname, IP, model..."
            className="w-full rounded-lg border border-border bg-background pl-9 pr-4 py-2 text-sm placeholder:text-muted-foreground focus:border-primary focus:outline-none focus:ring-1 focus:ring-primary"
          />
        </div>
        <SelectFilter
          value={statusFilter}
          onChange={(v) => { setStatusFilter(v as AssetStatus | ''); setPage(1); }}
          placeholder="All Statuses"
          options={ASSET_STATUSES.map((s) => ({ value: s, label: s }))}
        />
        <SelectFilter
          value={typeFilter}
          onChange={(v) => { setTypeFilter(v as AssetType | ''); setPage(1); }}
          placeholder="All Types"
          options={ASSET_TYPES.map((t) => ({ value: t, label: assetTypeLabel(t) }))}
        />
        <input
          value={datacenterFilter}
          onChange={(e) => { setDatacenterFilter(e.target.value); setPage(1); }}
          placeholder="Datacenter..."
          className="rounded-lg border border-border bg-background px-3 py-2 text-sm placeholder:text-muted-foreground focus:border-primary focus:outline-none focus:ring-1 focus:ring-primary w-32"
        />
        {(statusFilter || typeFilter || datacenterFilter || search) && (
          <button
            onClick={() => { setStatusFilter(''); setTypeFilter(''); setDatacenterFilter(''); setSearch(''); setPage(1); }}
            className="flex items-center gap-1 rounded-lg border border-border px-3 py-2 text-sm text-muted-foreground hover:bg-accent transition-colors"
          >
            <X className="h-3.5 w-3.5" />
            Clear
          </button>
        )}
      </div>

      <LongDownBanner
        servers={longDown.data ?? []}
        onShow={() => { setStatusFilter('OFFLINE'); setPage(1); }}
        onPlanAll={() => planFor((longDown.data ?? []).filter((s) => !s.maintenanceUntil))}
      />
      <MaintenanceDialog
        open={!!downPlan}
        onOpenChange={(o) => { if (!o) setDownPlan(null); }}
        preset={downPlan ? { scopeType: 'assets', scopeValues: downPlan.ids, label: downPlan.label } : undefined}
        defaultTitle="Server down, being fixed"
        defaultHours={24}
      />

      {/* Bulk actions */}
      {selectedIds.size > 0 && (
        <div className="flex items-center gap-3 rounded-lg border border-primary/30 bg-primary/5 px-4 py-2">
          <span className="text-sm text-foreground">{selectedIds.size} selected</span>
          <button
            onClick={handleBulkDelete}
            className="flex items-center gap-1.5 rounded-md bg-red-500 px-3 py-1.5 text-xs font-medium text-white hover:bg-red-600 transition-colors"
          >
            <Trash2 className="h-3.5 w-3.5" />
            Delete
          </button>
          <button
            onClick={() => setBulkEditOpen(true)}
            className="flex items-center gap-1.5 rounded-md border border-border px-3 py-1.5 text-xs font-medium text-foreground hover:bg-accent transition-colors"
          >
            <Pencil className="h-3.5 w-3.5" />
            Edit
          </button>
          <BulkEditDialog ids={Array.from(selectedIds)} open={bulkEditOpen} onOpenChange={setBulkEditOpen} />
          <button
            onClick={() => setMaintenanceOpen(true)}
            className="flex items-center gap-1.5 rounded-md border border-border px-3 py-1.5 text-xs font-medium text-foreground hover:bg-accent transition-colors"
          >
            <Wrench className="h-3.5 w-3.5" />
            Maintenance
          </button>
          <MaintenanceDialog
            open={maintenanceOpen}
            onOpenChange={setMaintenanceOpen}
            preset={{ scopeType: 'assets', scopeValues: Array.from(selectedIds), label: `${selectedIds.size} selected server${selectedIds.size === 1 ? '' : 's'}` }}
          />
          <button
            onClick={() => setSelectedIds(new Set())}
            className="ml-auto text-xs text-muted-foreground hover:text-foreground"
          >
            Clear selection
          </button>
        </div>
      )}

      {/* Table */}
      <div className="rounded-xl border border-border bg-card overflow-hidden">
        {isLoading ? (
          <DataCenterLoader label="Loading assets..." className="h-64" />
        ) : isError ? (
          <div className="flex h-64 flex-col items-center justify-center gap-3">
            <p className="text-sm text-muted-foreground">Failed to load assets — is the backend running?</p>
            <button
              onClick={() => refetch()}
              className="rounded-lg border border-border px-4 py-2 text-sm text-foreground hover:bg-accent"
            >
              Retry
            </button>
          </div>
        ) : assets.length === 0 ? (
          <EmptyState
            icon={Server}
            title="No assets found"
            description="Add your first asset or adjust the filters."
            action={
              <button
                onClick={() => setAddOpen(true)}
                className="flex items-center gap-2 rounded-lg bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90"
              >
                <Plus className="h-4 w-4" />
                Add Asset
              </button>
            }
          />
        ) : (
          <>
            <ul className="divide-y divide-border md:hidden">
              {assets.map((asset) => (
                <li key={asset.id} className="flex items-start gap-3 px-4 py-3 active:bg-accent/40" onClick={() => router.push(`/assets/${asset.id}`)}>
                  <input
                    type="checkbox"
                    checked={selectedIds.has(asset.id)}
                    onChange={() => toggleSelect(asset.id)}
                    onClick={(e) => e.stopPropagation()}
                    className="mt-1 h-4 w-4 rounded border-border"
                    aria-label={`Select ${asset.hostname}`}
                  />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate font-medium text-foreground">{asset.hostname}</span>
                      <StatusBadge status={asset.status} />
                    </div>
                    <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-muted-foreground">
                      <AssetTypeIcon type={asset.type} showLabel />
                      {asset.ipAddress && <span className="font-mono">{asset.ipAddress}</span>}
                    </div>
                    <div className="mt-0.5 truncate text-xs text-muted-foreground">
                      {[asset.vendor, asset.model].filter(Boolean).join(' ') || 'Model unknown'}
                      {asset.lastSeen && <> · seen {formatDistanceToNow(new Date(asset.lastSeen), { addSuffix: true })}</>}
                    </div>
                    {downById.has(asset.id) && (
                      <div className="mt-1.5">
                        <LongDownAction server={downById.get(asset.id)} onPlan={(d) => planFor([d])} />
                      </div>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          <div className="hidden overflow-x-auto md:block">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-border bg-muted/40">
                  <th className="w-10 px-4 py-3 text-left">
                    <input
                      type="checkbox"
                      checked={allSelected}
                      onChange={toggleAll}
                      className="rounded border-border"
                    />
                  </th>
                  <th className="px-4 py-3 text-left font-medium text-muted-foreground">Hostname</th>
                  <th className="px-4 py-3 text-left font-medium text-muted-foreground">IP Address</th>
                  <th className="px-4 py-3 text-left font-medium text-muted-foreground">Type</th>
                  <th className="px-4 py-3 text-left font-medium text-muted-foreground">Vendor / Model</th>
                  <th className="px-4 py-3 text-left font-medium text-muted-foreground">Status</th>
                  <th className="px-4 py-3 text-left font-medium text-muted-foreground">Last Seen</th>
                  <th className="px-4 py-3 text-right font-medium text-muted-foreground">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {assets.map((asset) => (
                  <tr
                    key={asset.id}
                    className="group hover:bg-accent/30 transition-colors cursor-pointer"
                    onClick={() => router.push(`/assets/${asset.id}`)}
                  >
                    <td className="px-4 py-3" onClick={(e) => e.stopPropagation()}>
                      <input
                        type="checkbox"
                        checked={selectedIds.has(asset.id)}
                        onChange={() => toggleSelect(asset.id)}
                        className="rounded border-border"
                      />
                    </td>
                    <td className="px-4 py-3">
                      <span className="font-medium text-foreground">{asset.hostname}</span>
                      {asset.displayName && asset.displayName !== asset.hostname && (
                        <span className="ml-1.5 text-xs text-muted-foreground">({asset.displayName})</span>
                      )}
                    </td>
                    <td className="px-4 py-3 font-mono text-xs text-muted-foreground">{asset.ipAddress}</td>
                    <td className="px-4 py-3">
                      <AssetTypeIcon type={asset.type} showLabel />
                    </td>
                    <td className="px-4 py-3 text-muted-foreground">
                      {[asset.vendor, asset.model].filter(Boolean).join(' ') || '—'}
                    </td>
                    <td className="px-4 py-3">
                      <StatusBadge status={asset.status} />
                    </td>
                    <td className="px-4 py-3 text-xs text-muted-foreground">
                      {asset.lastSeen
                        ? formatDistanceToNow(new Date(asset.lastSeen), { addSuffix: true })
                        : '—'}
                    </td>
                    <td className="px-4 py-3 text-right" onClick={(e) => e.stopPropagation()}>
                      <div className="flex items-center justify-end gap-1">
                        <LongDownAction server={downById.get(asset.id)} onPlan={(d) => planFor([d])} />
                        <button
                          onClick={() => handleDelete(asset.id, asset.hostname)}
                          aria-label={`Delete ${asset.hostname}`}
                          className="invisible rounded-md p-1.5 text-muted-foreground hover:bg-red-500/10 hover:text-red-500 transition-colors group-hover:visible"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          </>
        )}
      </div>

      {/* Pagination */}
      {(data?.total ?? 0) > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-3 text-sm text-muted-foreground">
          <div className="flex items-center gap-3">
            <span className="tabular-nums">
              Showing {(page - 1) * pageSize + 1}–{Math.min(page * pageSize, data?.total ?? 0)} of {data?.total ?? 0}
            </span>
            <label className="flex items-center gap-1.5">
              <span>Per page</span>
              <select
                id="assets-page-size"
                value={pageSize}
                onChange={(e) => { setPageSize(Number(e.target.value)); setPage(1); }}
                className="h-8 rounded-md border border-border bg-background px-1.5 text-sm text-foreground"
              >
                {[20, 50, 100].map((n) => (
                  <option key={n} value={n}>{n}</option>
                ))}
              </select>
            </label>
          </div>
          {totalPages > 1 && (
            <nav className="flex items-center gap-1" aria-label="Pages">
              <button
                onClick={() => setPage((p) => Math.max(1, p - 1))}
                disabled={page === 1}
                className="flex items-center gap-1 rounded-md border border-border px-2.5 py-1.5 hover:bg-accent disabled:opacity-50 transition-colors"
              >
                <ChevronLeft className="h-4 w-4" /> Previous
              </button>
              {pageNumbers(page, totalPages).map((n, i) =>
                n === null ? (
                  <span key={`gap${i}`} className="px-1">…</span>
                ) : (
                  <button
                    key={n}
                    onClick={() => setPage(n)}
                    aria-current={n === page ? 'page' : undefined}
                    className={`min-w-8 rounded-md border px-2 py-1.5 tabular-nums transition-colors ${n === page ? 'border-primary bg-primary/10 font-medium text-primary' : 'border-border hover:bg-accent'}`}
                  >
                    {n}
                  </button>
                ),
              )}
              <button
                onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                disabled={page === totalPages}
                className="flex items-center gap-1 rounded-md border border-border px-2.5 py-1.5 hover:bg-accent disabled:opacity-50 transition-colors"
              >
                Next <ChevronRight className="h-4 w-4" />
              </button>
            </nav>
          )}
        </div>
      )}

    </div>
  );
}

function FormField({ label, error, children }: { label: string; error?: string; children: React.ReactNode }) {
  return (
    <div className="space-y-1.5">
      <label className="text-sm font-medium text-foreground">{label}</label>
      {children}
      {error && <p className="text-xs text-red-500">{error}</p>}
    </div>
  );
}

function SelectFilter({
  value,
  onChange,
  placeholder,
  options,
}: {
  value: string;
  onChange: (v: string) => void;
  placeholder: string;
  options: { value: string; label: string }[];
}) {
  return (
    <Select.Root value={value || 'all'} onValueChange={(v) => onChange(v === 'all' ? '' : v)}>
      <Select.Trigger className="flex items-center gap-2 rounded-lg border border-border bg-background px-3 py-2 text-sm text-foreground hover:bg-accent outline-none min-w-[130px]">
        <Select.Value placeholder={placeholder} />
        <Select.Icon><ChevronDown className="h-3.5 w-3.5 text-muted-foreground" /></Select.Icon>
      </Select.Trigger>
      <Select.Portal>
        <Select.Content className="z-50 rounded-lg border border-border bg-popover p-1 shadow-lg">
          <Select.Viewport>
            <Select.Item value="all" className="flex items-center gap-2 rounded-md px-3 py-2 text-sm text-muted-foreground outline-none hover:bg-accent cursor-pointer">
              <Select.ItemText>{placeholder}</Select.ItemText>
              <Select.ItemIndicator><Check className="h-3.5 w-3.5" /></Select.ItemIndicator>
            </Select.Item>
            {options.map((opt) => (
              <Select.Item key={opt.value} value={opt.value} className="flex items-center gap-2 rounded-md px-3 py-2 text-sm text-foreground outline-none hover:bg-accent cursor-pointer">
                <Select.ItemText>{opt.label}</Select.ItemText>
                <Select.ItemIndicator><Check className="h-3.5 w-3.5" /></Select.ItemIndicator>
              </Select.Item>
            ))}
          </Select.Viewport>
        </Select.Content>
      </Select.Portal>
    </Select.Root>
  );
}

/** 1 … 4 5 6 … 12: first, last and the pages around the current one. */
function pageNumbers(page: number, total: number): Array<number | null> {
  const out: Array<number | null> = [];
  for (let n = 1; n <= total; n++) {
    if (n === 1 || n === total || Math.abs(n - page) <= 1) out.push(n);
    else if (out[out.length - 1] !== null) out.push(null);
  }
  return out;
}
