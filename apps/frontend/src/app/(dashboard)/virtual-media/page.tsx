'use client';

import { useState, useRef } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { apiGet, apiDelete, apiPost, api } from '@/lib/api';
import { useAssets } from '@/hooks/use-assets';
import { EmptyState } from '@/components/ui/empty-state';
import { PageLoader } from '@/components/ui/loading-spinner';
import { toast } from 'sonner';
import { format } from 'date-fns';
import * as Dialog from '@radix-ui/react-dialog';
import {
  Disc,
  Upload,
  Trash2,
  HardDrive,
  FileImage,
  Loader2,
  CheckCircle2,
  Play,
  Square,
  X,
} from 'lucide-react';

interface VirtualMedia {
  id: string;
  name: string;
  filename: string;
  fileSize: number;
  mimeType?: string;
  createdAt: string;
  uploadedBy?: string;
}

interface VirtualMediaMount {
  id: string;
  mediaId: string;
  assetId: string;
  status: string;
  mountedAt: string;
  asset?: { id: string; hostname: string; ipAddress: string };
  media?: { id: string; name: string; filename: string };
}

function formatBytes(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export default function VirtualMediaPage() {
  const [uploading, setUploading] = useState(false);
  const [mountDialogMedia, setMountDialogMedia] = useState<VirtualMedia | null>(null);
  const [selectedAssetId, setSelectedAssetId] = useState('');
  const fileRef = useRef<HTMLInputElement>(null);
  const qc = useQueryClient();

  const { data: mediaData, isLoading } = useQuery({
    queryKey: ['virtual-media'],
    queryFn: () => apiGet<{ items: VirtualMedia[] }>('/virtual-media/library'),
    staleTime: 30_000,
  });

  const { data: mountsData } = useQuery({
    queryKey: ['virtual-media-mounts'],
    queryFn: () => apiGet<{ items: VirtualMediaMount[] }>('/virtual-media/mounts'),
    staleTime: 15_000,
  });

  const { data: assetsData } = useAssets({ limit: 100 });

  const deleteMedia = useMutation({
    mutationFn: (id: string) => apiDelete<void>(`/virtual-media/${id}`),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['virtual-media'] });
      toast.success('Image deleted');
    },
    onError: () => toast.error('Failed to delete image'),
  });

  const mountMedia = useMutation({
    mutationFn: ({ mediaId, assetId }: { mediaId: string; assetId: string }) =>
      apiPost<VirtualMediaMount>(`/virtual-media/${mediaId}/mount/${assetId}`),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['virtual-media-mounts'] });
      toast.success('Media mounted successfully');
      setMountDialogMedia(null);
      setSelectedAssetId('');
    },
    onError: (e: Error) => toast.error(`Mount failed: ${e.message}`),
  });

  const unmountMedia = useMutation({
    mutationFn: (mountId: string) => apiDelete<void>(`/virtual-media/mounts/${mountId}`),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['virtual-media-mounts'] });
      toast.success('Media unmounted');
    },
    onError: () => toast.error('Failed to unmount media'),
  });

  const handleUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    const formData = new FormData();
    formData.append('file', file);
    formData.append('name', file.name.replace(/\.[^.]+$/, ''));

    setUploading(true);
    try {
      await api.post('/virtual-media/upload', formData, {
        headers: { 'Content-Type': 'multipart/form-data' },
      });
      qc.invalidateQueries({ queryKey: ['virtual-media'] });
      toast.success('Image uploaded successfully');
    } catch {
      toast.error('Upload failed');
    } finally {
      setUploading(false);
      if (fileRef.current) fileRef.current.value = '';
    }
  };

  const media = mediaData?.items ?? [];
  const mounts = mountsData?.items ?? [];
  const assets = assetsData?.items ?? [];

  const getMountForMedia = (mediaId: string) =>
    mounts.find((m) => m.mediaId === mediaId && m.status === 'MOUNTED');

  const getIcon = (filename: string) => {
    const ext = filename.split('.').pop()?.toLowerCase();
    if (ext === 'iso') return Disc;
    if (ext === 'img') return FileImage;
    return HardDrive;
  };

  return (
    <div className="space-y-5">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-bold text-foreground">Virtual Media</h1>
          <p className="text-sm text-muted-foreground">Manage ISO images and virtual disk images</p>
        </div>
        <div>
          <input
            ref={fileRef}
            type="file"
            accept=".iso,.img,.vmdk"
            className="hidden"
            onChange={handleUpload}
          />
          <button
            onClick={() => fileRef.current?.click()}
            disabled={uploading}
            className="flex items-center gap-2 rounded-lg bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90 disabled:opacity-60"
          >
            {uploading ? <Loader2 className="h-4 w-4 animate-spin" /> : <Upload className="h-4 w-4" />}
            Upload Image
          </button>
        </div>
      </div>

      <div className="flex flex-wrap gap-2">
        {['.iso', '.img', '.vmdk'].map((ext) => (
          <span key={ext} className="rounded-full border border-border px-3 py-0.5 text-xs text-muted-foreground">
            {ext}
          </span>
        ))}
      </div>

      {isLoading ? (
        <PageLoader />
      ) : media.length === 0 ? (
        <EmptyState
          icon={Disc}
          title="No virtual media"
          description="Upload ISO images or virtual disk images to mount them on remote servers."
          action={
            <button
              onClick={() => fileRef.current?.click()}
              className="flex items-center gap-2 rounded-lg bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90"
            >
              <Upload className="h-4 w-4" />
              Upload Image
            </button>
          }
        />
      ) : (
        <div className="rounded-xl border border-border bg-card overflow-hidden">
          <div className="border-b border-border bg-muted/40 px-4 py-3">
            <p className="text-xs font-medium text-muted-foreground">{media.length} image{media.length !== 1 ? 's' : ''} in library</p>
          </div>
          <div className="divide-y divide-border">
            {media.map((item) => {
              const Icon = getIcon(item.filename);
              const activeMount = getMountForMedia(item.id);
              const isMounted = !!activeMount;
              return (
                <div key={item.id} className="flex items-center gap-4 px-4 py-3 hover:bg-accent/30 transition-colors">
                  <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-muted">
                    <Icon className="h-5 w-5 text-primary" />
                  </div>
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-medium text-foreground">{item.name}</p>
                    <p className="text-xs text-muted-foreground">
                      {item.filename} · {formatBytes(item.fileSize)} · Uploaded {format(new Date(item.createdAt), 'MMM d, yyyy')}
                    </p>
                    {isMounted && activeMount.asset && (
                      <p className="text-xs text-green-500 mt-0.5">Mounted on {activeMount.asset.hostname}</p>
                    )}
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    {isMounted && (
                      <span className="flex items-center gap-1 text-xs text-green-500">
                        <CheckCircle2 className="h-3.5 w-3.5" />
                        Mounted
                      </span>
                    )}
                    <button
                      onClick={() => {
                        if (isMounted && activeMount) {
                          unmountMedia.mutate(activeMount.id);
                        } else {
                          setMountDialogMedia(item);
                          setSelectedAssetId(assets[0]?.id ?? '');
                        }
                      }}
                      disabled={unmountMedia.isPending}
                      className={`flex items-center gap-1 rounded-md px-2.5 py-1.5 text-xs transition-colors disabled:opacity-60 ${
                        isMounted
                          ? 'bg-red-500/10 text-red-500 hover:bg-red-500/20'
                          : 'bg-green-500/10 text-green-600 dark:text-green-400 hover:bg-green-500/20'
                      }`}
                    >
                      {isMounted ? <Square className="h-3 w-3" /> : <Play className="h-3 w-3" />}
                      {isMounted ? 'Unmount' : 'Mount'}
                    </button>
                    <button
                      onClick={() => {
                        if (confirm(`Delete "${item.name}"?`)) deleteMedia.mutate(item.id);
                      }}
                      className="rounded-md p-1.5 text-muted-foreground hover:bg-red-500/10 hover:text-red-500 transition-colors"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Mount target selector dialog */}
      <Dialog.Root open={!!mountDialogMedia} onOpenChange={(open) => { if (!open) setMountDialogMedia(null); }}>
        <Dialog.Portal>
          <Dialog.Overlay className="fixed inset-0 z-40 bg-background/60 backdrop-blur-sm" />
          <Dialog.Content className="fixed left-1/2 top-1/2 z-50 w-full max-w-sm -translate-x-1/2 -translate-y-1/2 rounded-xl border border-border bg-card p-6 shadow-xl">
            <div className="mb-4 flex items-center justify-between">
              <Dialog.Title className="text-base font-semibold text-foreground">
                Mount: {mountDialogMedia?.name}
              </Dialog.Title>
              <Dialog.Close asChild>
                <button className="rounded-md p-1 text-muted-foreground hover:bg-accent"><X className="h-4 w-4" /></button>
              </Dialog.Close>
            </div>
            <div className="space-y-3">
              <label className="block text-sm font-medium text-foreground">Target Asset</label>
              {assets.length === 0 ? (
                <p className="text-sm text-muted-foreground">No assets available. Add an asset first.</p>
              ) : (
                <select
                  value={selectedAssetId}
                  onChange={(e) => setSelectedAssetId(e.target.value)}
                  className="form-input w-full"
                >
                  {assets.map((a) => (
                    <option key={a.id} value={a.id}>{a.hostname} ({a.ipAddress})</option>
                  ))}
                </select>
              )}
              <div className="flex justify-end gap-2 pt-2">
                <Dialog.Close asChild>
                  <button className="rounded-lg border border-border px-3 py-1.5 text-sm text-foreground hover:bg-accent">Cancel</button>
                </Dialog.Close>
                <button
                  onClick={() => {
                    if (mountDialogMedia && selectedAssetId) {
                      mountMedia.mutate({ mediaId: mountDialogMedia.id, assetId: selectedAssetId });
                    }
                  }}
                  disabled={!selectedAssetId || mountMedia.isPending}
                  className="flex items-center gap-1.5 rounded-lg bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground hover:opacity-90 disabled:opacity-60"
                >
                  {mountMedia.isPending && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                  Mount
                </button>
              </div>
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </div>
  );
}
