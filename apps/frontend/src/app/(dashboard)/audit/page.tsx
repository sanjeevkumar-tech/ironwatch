'use client';

import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { apiGet } from '@/lib/api';
import { EmptyState } from '@/components/ui/empty-state';
import { PageLoader } from '@/components/ui/loading-spinner';
import { formatDistanceToNow, format } from 'date-fns';
import {
  Shield,
  Search,
  LogIn,
  LogOut,
  UserPlus,
  Settings,
  Trash2,
  Edit,
  Eye,
  AlertTriangle,
  ChevronLeft,
  ChevronRight,
} from 'lucide-react';

interface AuditLog {
  id: string;
  userId?: string;
  userEmail?: string;
  userUsername?: string;
  action: string;
  resource: string;
  resourceId?: string;
  ipAddress?: string;
  userAgent?: string;
  metadata?: Record<string, unknown>;
  createdAt: string;
}

const ACTION_ICONS: Record<string, typeof Shield> = {
  LOGIN: LogIn,
  LOGOUT: LogOut,
  CREATE: UserPlus,
  UPDATE: Edit,
  DELETE: Trash2,
  READ: Eye,
  SETTINGS: Settings,
};

const ACTION_COLORS: Record<string, string> = {
  LOGIN: 'text-green-500 bg-green-500/10',
  LOGOUT: 'text-slate-500 bg-slate-500/10',
  CREATE: 'text-blue-500 bg-blue-500/10',
  UPDATE: 'text-yellow-500 bg-yellow-500/10',
  DELETE: 'text-red-500 bg-red-500/10',
  READ: 'text-muted-foreground bg-muted',
  SETTINGS: 'text-purple-500 bg-purple-500/10',
};

export default function AuditPage() {
  const [search, setSearch] = useState('');
  const [action, setAction] = useState('');
  const [page, setPage] = useState(1);

  const { data: logsData, isLoading, error } = useQuery({
    queryKey: ['audit-logs', search, action, page],
    queryFn: () =>
      apiGet<{ items: AuditLog[]; total: number; totalPages: number }>('/audit', {
        search: search || undefined,
        action: action || undefined,
        page,
        limit: 25,
      }),
    staleTime: 15_000,
    retry: (count, err) => (err as { response?: { status?: number } })?.response?.status !== 403 && count < 2,
  });
  // The audit log is for administrators (IW-AUD-061)
  const forbidden = (error as { response?: { status?: number } } | null)?.response?.status === 403;

  const logs = logsData?.items ?? [];
  const totalPages = (logsData as { totalPages?: number })?.totalPages ?? 1;

  return (
    <div className="space-y-5">
      <div>
        <h1 className="text-2xl font-bold text-foreground">Audit Logs</h1>
        <p className="text-sm text-muted-foreground">Track all actions performed in your organization</p>
      </div>

      {/* Filters */}
      <div className="flex flex-wrap gap-3">
        <div className="relative flex-1 min-w-[200px]">
          <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
          <input
            value={search}
            onChange={(e) => { setSearch(e.target.value); setPage(1); }}
            placeholder="Search by user, resource..."
            className="w-full rounded-lg border border-border bg-background pl-9 pr-3 py-2 text-sm focus:border-primary focus:outline-none focus:ring-1 focus:ring-primary"
          />
        </div>
        <select
          value={action}
          onChange={(e) => { setAction(e.target.value); setPage(1); }}
          className="rounded-lg border border-border bg-background px-3 py-2 text-sm focus:outline-none"
        >
          <option value="">All Actions</option>
          <option value="LOGIN">Login</option>
          <option value="LOGOUT">Logout</option>
          <option value="CREATE">Create</option>
          <option value="UPDATE">Update</option>
          <option value="DELETE">Delete</option>
          <option value="READ">Read</option>
        </select>
      </div>

      {isLoading ? (
        <PageLoader />
      ) : forbidden ? (
        <EmptyState icon={Shield} title="Administrators only" description="Ask an owner or administrator of your organization if you need to see who did what." />
      ) : logs.length === 0 ? (
        <EmptyState
          icon={Shield}
          title="No audit logs"
          description="Actions performed in your organization will appear here."
        />
      ) : (
        <>
          <div className="rounded-xl border border-border bg-card overflow-hidden">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-border bg-muted/40">
                  <th className="px-4 py-3 text-left font-medium text-muted-foreground">Action</th>
                  <th className="px-4 py-3 text-left font-medium text-muted-foreground">User</th>
                  <th className="px-4 py-3 text-left font-medium text-muted-foreground">Resource</th>
                  <th className="px-4 py-3 text-left font-medium text-muted-foreground">IP Address</th>
                  <th className="px-4 py-3 text-left font-medium text-muted-foreground">Time</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {logs.map((log) => {
                  const ActionIcon = ACTION_ICONS[log.action] ?? AlertTriangle;
                  const colorClass = ACTION_COLORS[log.action] ?? 'text-muted-foreground bg-muted';
                  return (
                    <tr key={log.id} className="hover:bg-accent/30 transition-colors">
                      <td className="px-4 py-3">
                        <span className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs font-medium ${colorClass}`}>
                          <ActionIcon className="h-3 w-3" />
                          {log.action}
                        </span>
                      </td>
                      <td className="px-4 py-3">
                        <p className="font-medium text-foreground">{log.userUsername || log.userEmail || '—'}</p>
                        {log.userEmail && log.userUsername && (
                          <p className="text-xs text-muted-foreground">{log.userEmail}</p>
                        )}
                      </td>
                      <td className="px-4 py-3">
                        <p className="font-mono text-xs text-foreground">{log.resource}</p>
                        {log.resourceId && (
                          <p className="text-xs text-muted-foreground truncate max-w-[120px]">{log.resourceId}</p>
                        )}
                      </td>
                      <td className="px-4 py-3 font-mono text-xs text-muted-foreground">
                        {log.ipAddress || '—'}
                      </td>
                      <td className="px-4 py-3 text-xs text-muted-foreground">
                        <span title={format(new Date(log.createdAt), 'PPpp')}>
                          {formatDistanceToNow(new Date(log.createdAt), { addSuffix: true })}
                        </span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          {/* Pagination */}
          {totalPages > 1 && (
            <div className="flex items-center justify-between">
              <p className="text-xs text-muted-foreground">
                Page {page} of {totalPages}
              </p>
              <div className="flex gap-1">
                <button
                  onClick={() => setPage((p) => Math.max(1, p - 1))}
                  disabled={page === 1}
                  className="rounded-lg border border-border p-2 text-muted-foreground hover:bg-accent disabled:opacity-40"
                >
                  <ChevronLeft className="h-4 w-4" />
                </button>
                <button
                  onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                  disabled={page === totalPages}
                  className="rounded-lg border border-border p-2 text-muted-foreground hover:bg-accent disabled:opacity-40"
                >
                  <ChevronRight className="h-4 w-4" />
                </button>
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
}
