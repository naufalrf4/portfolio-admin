'use client';

import { useState } from 'react';
import { Database, Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip';

interface IngestButtonProps {
  docId: string;
  indexed: boolean;
  compact?: boolean;
}

export function IngestButton({ docId, indexed, compact = false }: IngestButtonProps) {
  const [loading, setLoading] = useState(false);

  const handleIngest = async () => {
    setLoading(true);
    try {
      const response = await fetch(`/api/v1/admin/knowledge/${encodeURIComponent(docId)}/ingest`, {
        method: 'POST',
      });
      const result = await response.json();
      if (!response.ok || !result.success) throw new Error('Queue request failed');
      toast.success('Document queued for indexing.');
    } catch {
      toast.error('Could not queue the document. Try again.');
    } finally {
      setLoading(false);
    }
  };

  const label = loading ? 'Queueing…' : indexed ? 'Re-ingest to RAG' : 'Ingest to RAG';
  const button = (
    <Button
      variant={compact ? 'ghost' : 'primary'}
      size={compact ? 'icon-sm' : 'default'}
      aria-label={label}
      onClick={handleIngest}
      disabled={loading}
    >
      {loading ? (
        <Loader2 className="h-4 w-4 animate-spin" />
      ) : (
        <Database className={compact ? 'h-4 w-4 text-[var(--teal)]' : 'h-4 w-4'} />
      )}
      {!compact && label}
    </Button>
  );

  if (!compact) return button;
  return (
    <TooltipProvider>
      <Tooltip>
        <TooltipTrigger asChild>{button}</TooltipTrigger>
        <TooltipContent side="top">{label}</TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}
