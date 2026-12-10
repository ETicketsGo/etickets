'use client';

import { useParams } from 'next/navigation';
import { LayoutDesigner } from '@/components/layout-editor/layout-designer';

/** The seat designer on its own page. Everything it does lives in `LayoutDesigner`. */
export default function LayoutEditorPage() {
  const { screenId, layoutId } = useParams<{ screenId: string; layoutId: string }>();
  return <LayoutDesigner screenId={screenId} layoutId={layoutId} />;
}
