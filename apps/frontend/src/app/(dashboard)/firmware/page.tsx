'use client';

import { useState, useRef } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { apiGet, api } from '@/lib/api';
import { EmptyState } from '@/components/ui/empty-state';
import { PageLoader } from '@/components/ui/loading-spinner';
import * as Dialog from '@radix-ui/react-dialog';
import { toast } from 'sonner';
import { format } from 'date-fns';
import {
  HardDrive,
  Upload,
  ArrowUpCircle,
  CheckCircle2,
  XCircle,
  Clock,
  RefreshCw,
  X,
  Loader2,
  Server,
} from 'lucide-react';

interface AssetFirmwareInfo {
  assetId: string;
  hostname: string;
  ipAddress: string;
  vendor: string;
  model: string;
  bios?: string;
  bmc?: string;
  nic?: string;
  latestAvailable?: {
    bios?: string;
    bmc?: string;
  };
  hasUpdates: boolean;
}

interface FirmwareUpdate {
  id: string;
  assetId: string;
  assetHostname: string;
  component: string;
  fromVersion: string;
  toVersion: string;
  status: 'PENDING' | 'RUNNING' | 'COMPLETED' | 'FAILED' | 'SCHEDULED';
  scheduledAt?: string;
  startedAt?: string;
  completedAt?: string;
  createdAt: string;
  errorMessage?: string;
}

export default function FirmwarePage() {
  const [uploadOpen, setUploadOpen] = useState(false);
  const [selectedAsset, setSelectedAsset] = useState('');
  const [component, setComponent] = useState('bmc');
  const [file, setFile] = useState<File | null>(null);
  const [activeTab, setActiveTab] = useState<'assets' | 'history' | 'scheduled'>('assets');
  const fileRef = useRef<HTMLInputElement>(null);
  const qc = useQueryClient();

  const { data: assetsData, isLoading } = useQuery({
    queryKey: ['firmware-assets'],
    queryFn: () => apiGet<{ items: AssetFirmwareInfo[] }>('/firmware/assets'),
    staleTime: 60_000,
  });

  const { data: historyData } = useQuery({
    queryKey: ['firmware-history'],
    queryFn: () => apiGet<{ items: FirmwareUpdate[] }>('/firmware'),
    staleTime: 15_000,
    refetchInterval: 30_000,
  });

  const { data: scheduledData } = useQuery({
    queryKey: ['firmware-scheduled'],
    queryFn: () => apiGet<{ items: FirmwareUpdate[] }>('/firmware', { status: 'SCHEDULED' }),
    staleTime: 15_000,
  });

  const uploadFirmware = useMutation({
    mutationFn: async () => {
      if (!file || !selectedAsset) throw new Error('File and asset required');
      const formData = new FormData();
      formData.append('file', file);
      formData.append('component', component);
      const res = await api.post(`/firmware/assets/${selectedAsset}/upload`, formData, {
        headers: { 'Content-Type': 'multipart/form-data' },
      });
      return res.data;
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['firmware-assets'] });
      qc.invalidateQueries({ queryKey: ['firmware-history'] });
      toast.success('Firmware uploaded and update scheduled');
      setUploadOpen(false);
      setFile(null);
      setSelectedAsset('');
    },
    onError: () => toast.error('Firmware upload failed'),
  });

  const assets = assetsData?.items ?? [];
  const history = historyData?.items ?? [];
  const scheduled = scheduledData?.items ?? [];

  const assetsWithUpdates = assets.filter((a) => a.hasUpdates);

  const statusIcon = (status: FirmwareUpdate['status']) => {
    switch (status) {
      case 'COMPLETED': return <CheckCircle2 className="h-4 w-4 text-green-500" />;
      case 'FAILED': return <XCircle className="h-4 w-4 text-red-500" />;
      case 'RUNNING': return <RefreshCw className="h-4 w-4 text-blue-500 animate-spin" />;
      case 'SCHEDULED': return <Clock className="h-4 w-4 text-yellow-500" />;
      default: return <Clock className="h-4 w-4 text-muted-foreground" />;
    }
  };

  return (
    <div className="space-y-5">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-bold text-foreground">Firmware Management</h1>
          <p className="text-sm text-muted-foreground">
            Manage and update firmware across your infrastructure
            {assetsWithUpdates.length > 0 && (
              <span className="ml-2 rounded-full bg-orange-500/10 px-2 py-0.5 text-xs font-medium text-orange-500">
                {assetsWithUpdates.length} updates available
              </span>
            )}
          </p>
        </div>
        <Dialog.Root open={uploadOpen} onOpenChange={setUploadOpen}>
          <Dialog.Trigger asChild>
            <button className="flex items-center gap-2 rounded-lg bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90">
              <Upload className="h-4 w-4" />
              Upload Firmware
            </button>
          </Dialog.Trigger>
          <Dialog.Portal>
            <Dialog.Overlay className="fixed inset-0 z-40 bg-background/60 backdrop-blur-sm" />
            <Dialog.Content className="fixed left-1/2 top-1/2 z-50 w-full max-w-md -translate-x-1/2 -translate-y-1/2 rounded-xl border border-border bg-card p-6 shadow-xl">
              <div className="mb-5 flex items-center justify-between">
                <Dialog.Title className="text-lg font-semibold">Upload Firmware</Dialog.Title>
                <Dialog.Close asChild>
                  <button className="rounded-md p-1 text-muted-foreground hover:bg-accent"><X className="h-4 w-4" /></button>
                </Dialog.Close>
              </div>
              <div className="space-y-4">
                <div className="space-y-1.5">
                  <label className="text-sm font-medium text-foreground">Target Asset</label>
                  <select
                    value={selectedAsset}
                    onChange={(e) => setSelectedAsset(e.target.value)}
                    className="w-full rounded-lg border border-border bg-background px-3 py-2 text-sm focus:outline-none"
                  >
                    <option value="">Select an asset...</option>
                    {assets.map((a) => (
                      <option key={a.assetId} value={a.assetId}>{a.hostname} ({a.ipAddress})</option>
                    ))}
                  </select>
                </div>
                <div className="space-y-1.5">
                  <label className="text-sm font-medium text-foreground">Component</label>
                  <select
                    value={component}
                    onChange={(e) => setComponent(e.target.value)}
                    className="w-full rounded-lg border border-border bg-background px-3 py-2 text-sm focus:outline-none"
                  >
                    <option value="bmc">BMC / iDRAC / iLO</option>
                    <option value="bios">BIOS / UEFI</option>
                    <option value="nic">NIC Firmware</option>
                    <option value="storage">Storage Controller</option>
                    <option value="other">Other</option>
                  </select>
                </div>
                <div className="space-y-1.5">
                  <label className="text-sm font-medium text-foreground">Firmware File</label>
                  <input
                    ref={fileRef}
                    type="file"
                    accept=".bin,.img,.ima,.rom,.fd,.cap,.efi,.hpm,.fw,.fwpkg,.flash,.signed,.pldm,.uxz,.upd,.d9,.exe,.pkg,.zip,.tar,.tgz,.gz"
                    onChange={(e) => setFile(e.target.files?.[0] ?? null)}
                    className="hidden"
                  />
                  <button
                    type="button"
                    onClick={() => fileRef.current?.click()}
                    className="flex w-full flex-col items-center justify-center gap-2 rounded-lg border-2 border-dashed border-border py-6 text-sm text-muted-foreground hover:border-primary hover:text-primary transition-colors"
                  >
                    <Upload className="h-6 w-6" />
                    {file ? (
                      <span className="text-foreground font-medium">{file.name}</span>
                    ) : (
                      <span>Click to select firmware file</span>
                    )}
                  </button>
                </div>
                <div className="rounded-lg border border-yellow-500/20 bg-yellow-500/5 p-3">
                  <p className="text-xs text-yellow-600 dark:text-yellow-400">
                    Firmware updates will be applied immediately. Ensure the server is not running critical workloads.
                  </p>
                </div>
                <div className="flex justify-end gap-3 pt-1">
                  <Dialog.Close asChild>
                    <button type="button" className="rounded-lg border border-border px-4 py-2 text-sm text-foreground hover:bg-accent">Cancel</button>
                  </Dialog.Close>
                  <button
                    onClick={() => uploadFirmware.mutate()}
                    disabled={!file || !selectedAsset || uploadFirmware.isPending}
                    className="flex items-center gap-2 rounded-lg bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90 disabled:opacity-60"
                  >
                    {uploadFirmware.isPending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Upload className="h-3.5 w-3.5" />}
                    Upload & Apply
                  </button>
                </div>
              </div>
            </Dialog.Content>
          </Dialog.Portal>
        </Dialog.Root>
      </div>

      {/* Tab navigation */}
      <div className="flex rounded-lg border border-border bg-muted p-1 w-fit">
        {[
          { value: 'assets', label: 'Assets' },
          { value: 'scheduled', label: `Scheduled (${scheduled.length})` },
          { value: 'history', label: 'Update History' },
        ].map(({ value, label }) => (
          <button
            key={value}
            onClick={() => setActiveTab(value as typeof activeTab)}
            className={`rounded-md px-3 py-1.5 text-sm font-medium transition-colors ${
              activeTab === value ? 'bg-background text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground'
            }`}
          >
            {label}
          </button>
        ))}
      </div>

      {activeTab === 'assets' && (
        isLoading ? <PageLoader /> : assets.length === 0 ? (
          <EmptyState icon={HardDrive} title="No firmware data" description="Add assets with IPMI/Redfish support to see firmware information." />
        ) : (
          <div className="rounded-xl border border-border bg-card overflow-hidden">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-border bg-muted/40">
                  <th className="px-4 py-3 text-left font-medium text-muted-foreground">Asset</th>
                  <th className="px-4 py-3 text-left font-medium text-muted-foreground">BIOS</th>
                  <th className="px-4 py-3 text-left font-medium text-muted-foreground">BMC</th>
                  <th className="px-4 py-3 text-left font-medium text-muted-foreground">NIC</th>
                  <th className="px-4 py-3 text-left font-medium text-muted-foreground">Updates</th>
                  <th className="px-4 py-3 text-right font-medium text-muted-foreground">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {assets.map((asset) => (
                  <tr key={asset.assetId} className="hover:bg-accent/30">
                    <td className="px-4 py-3">
                      <div className="flex items-center gap-2">
                        <Server className="h-4 w-4 text-blue-500" />
                        <div>
                          <p className="font-medium text-foreground">{asset.hostname}</p>
                          <p className="text-xs text-muted-foreground">{asset.vendor} {asset.model}</p>
                        </div>
                      </div>
                    </td>
                    <td className="px-4 py-3 font-mono text-xs text-foreground">{asset.bios || '—'}</td>
                    <td className="px-4 py-3 font-mono text-xs text-foreground">{asset.bmc || '—'}</td>
                    <td className="px-4 py-3 font-mono text-xs text-foreground">{asset.nic || '—'}</td>
                    <td className="px-4 py-3">
                      {asset.hasUpdates ? (
                        <span className="flex items-center gap-1 text-xs text-orange-500">
                          <ArrowUpCircle className="h-3.5 w-3.5" />
                          Available
                        </span>
                      ) : (
                        <span className="flex items-center gap-1 text-xs text-green-500">
                          <CheckCircle2 className="h-3.5 w-3.5" />
                          Up to date
                        </span>
                      )}
                    </td>
                    <td className="px-4 py-3 text-right">
                      <button
                        onClick={() => { setSelectedAsset(asset.assetId); setUploadOpen(true); }}
                        className="flex items-center gap-1 rounded-md border border-border px-2.5 py-1 text-xs text-foreground hover:bg-accent transition-colors ml-auto"
                      >
                        <Upload className="h-3 w-3" />
                        Upload
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )
      )}

      {activeTab === 'scheduled' && (
        scheduled.length === 0 ? (
          <EmptyState icon={Clock} title="No scheduled updates" description="No firmware updates are currently scheduled." />
        ) : (
          <div className="space-y-2">
            {scheduled.map((update) => (
              <UpdateCard key={update.id} update={update} statusIcon={statusIcon(update.status)} />
            ))}
          </div>
        )
      )}

      {activeTab === 'history' && (
        history.length === 0 ? (
          <EmptyState icon={HardDrive} title="No update history" description="Firmware update history will appear here." />
        ) : (
          <div className="rounded-xl border border-border bg-card overflow-hidden">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-border bg-muted/40">
                  <th className="px-4 py-3 text-left font-medium text-muted-foreground">Asset</th>
                  <th className="px-4 py-3 text-left font-medium text-muted-foreground">Component</th>
                  <th className="px-4 py-3 text-left font-medium text-muted-foreground">From</th>
                  <th className="px-4 py-3 text-left font-medium text-muted-foreground">To</th>
                  <th className="px-4 py-3 text-left font-medium text-muted-foreground">Status</th>
                  <th className="px-4 py-3 text-left font-medium text-muted-foreground">Date</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {history.map((update) => (
                  <tr key={update.id} className="hover:bg-accent/30">
                    <td className="px-4 py-3 font-medium text-foreground">{update.assetHostname}</td>
                    <td className="px-4 py-3 capitalize text-muted-foreground">{update.component}</td>
                    <td className="px-4 py-3 font-mono text-xs text-muted-foreground">{update.fromVersion || '—'}</td>
                    <td className="px-4 py-3 font-mono text-xs text-foreground">{update.toVersion}</td>
                    <td className="px-4 py-3">
                      <div className="flex items-center gap-1.5">
                        {statusIcon(update.status)}
                        <span className={`text-xs font-medium ${
                          update.status === 'COMPLETED' ? 'text-green-500' :
                          update.status === 'FAILED' ? 'text-red-500' :
                          update.status === 'RUNNING' ? 'text-blue-500' : 'text-muted-foreground'
                        }`}>{update.status}</span>
                      </div>
                    </td>
                    <td className="px-4 py-3 text-xs text-muted-foreground">
                      {format(new Date(update.createdAt), 'MMM d, yyyy HH:mm')}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )
      )}
    </div>
  );
}

function UpdateCard({ update, statusIcon }: { update: FirmwareUpdate; statusIcon: React.ReactNode }) {
  return (
    <div className="flex items-center justify-between rounded-xl border border-border bg-card p-4">
      <div className="flex items-center gap-3">
        {statusIcon}
        <div>
          <p className="font-medium text-foreground">{update.assetHostname}</p>
          <p className="text-xs text-muted-foreground">
            {update.component} update: {update.fromVersion || '?'} → {update.toVersion}
          </p>
        </div>
      </div>
      <div className="text-right">
        {update.scheduledAt && (
          <p className="text-xs text-muted-foreground">
            Scheduled: {format(new Date(update.scheduledAt), 'MMM d, HH:mm')}
          </p>
        )}
      </div>
    </div>
  );
}
