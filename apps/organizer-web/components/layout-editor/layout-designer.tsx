'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useRouter } from 'next/navigation';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Accessibility,
  Armchair,
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  Check,
  EyeOff,
  HandHeart,
  Lock,
  MapPin,
  PenLine,
  Plus,
  RotateCcw,
  RotateCw,
  Trash2,
  Undo2,
  X,
} from 'lucide-react';
import {
  api,
  Badge,
  Button,
  ButtonLink,
  Card,
  Dialog,
  ErrorState,
  Input,
  PageHeader,
  Select,
  Skeleton,
  TabPanel,
  Tabs,
  VenueMap,
  errorMessage,
  money,
  useToast,
  type VenueSectionSummary,
} from '@eticketsgo/web-kit';
import {
  SEAT_KIND_LABEL,
  countLayoutDocument,
  countLayoutRows,
  usedCategoryKeys,
  type LayoutDocument,
  type LayoutSeatKind,
} from '@eticketsgo/shared-types';
import { SeatGrid } from '@/components/layout-editor/seat-grid';
import { BlockPreview } from '@/components/layout-editor/block-preview';
import { LandmarkPlan } from '@/components/layout-editor/landmark-plan';
import {
  AddUnitsDialog,
  BlockLookTools,
  RowTools,
  rowsOfSection,
} from '@/components/layout-editor/design-tools';
import { addUnits, phase2Problems } from '@/lib/layout-editor-phase2';
import {
  addBlock,
  addCategory,
  addSeatsToRow,
  blockOverlaps,
  documentProblems,
  drawnOutlineProblem,
  moveBlock,
  newBlockProblem,
  outlineOverlaps,
  placeBlock,
  rotateBlock,
  uniqueName,
  mergeProblem,
  mergeWithNext,
  parseRef,
  removeCategory,
  removeCategoryProblem,
  removeSection,
  renameSection,
  seatName,
  seatsInRow,
  sectionHasMixedCategories,
  setBlockSize,
  setKinds,
  setSectionCategory,
  splitSection,
  suggestBlockSize,
  updateCategory,
  type NewBlock,
} from '@/lib/layout-editor';
import { rectangleFromCorners, sameCorner, type Pt } from '@/lib/block-geometry';
import { venueCurrency } from '@/app/organizer/venue-spaces';

/**
 * Edit a draft seat layout: the seat map, and a side panel for what is selected.
 *
 * -- WHY THIS PAGE EXISTS -----------------------------------------------------------------
 * A draft could be previewed, published, cloned or rebuilt from another template - and never
 * changed. The owner built a 100-seat arena, got 110 seats and a $84.98 price he never typed,
 * and had no way to remove a seat, divide a section, price a category or mark a wheelchair
 * space. This is the place to do all of it, on the draft, before anything is sold.
 *
 * -- HOW IT IS LAID OUT ---------------------------------------------------------------------
 * One editing surface, not a scroll of forms: the room on the left (a venue map to pick a
 * block, then that block's seats), and on the right a panel with three tabs - the seats
 * selected, the section or block they are in, and the ticket categories with their prices.
 * Every change is local until "Save draft"; the totals above the map change as you work, and
 * Undo steps back through the changes since the page opened or last saved.
 *
 * -- BLOCKS ON A VENUE MAP --------------------------------------------------------------------
 * A block can be added (a rectangle, or the outline of a block already there, so a new block
 * matches the room's family of shapes), or DRAWN on the map where its seats are: drag a
 * rectangle, or tap the corners of any outline (the way that works on a phone). It is then moved
 * by dragging it or with arrows, turned, and removed. The map draws outlines only; seats belong to rows, so moving a block never moves
 * a seat from one price to another. Overlapping another block is allowed but said in words,
 * because a buyer could not tap the block underneath.
 *
 * -- WHAT CANNOT BE BROKEN FROM HERE --------------------------------------------------------
 * Only a DRAFT is saved; the API refuses anything else. A published layout opens read-only,
 * with "Clone to change it", because sold seats point at it.
 */

type PanelTab = 'selection' | 'section' | 'categories';

const KIND_ACTIONS: { kind: LayoutSeatKind; label: string; icon: typeof Accessibility }[] = [
  { kind: 'SEAT', label: 'Ordinary seat', icon: Armchair },
  { kind: 'WHEELCHAIR', label: 'Wheelchair space', icon: Accessibility },
  { kind: 'COMPANION', label: 'Companion seat', icon: HandHeart },
  { kind: 'RESTRICTED_VIEW', label: 'Restricted view', icon: EyeOff },
  { kind: 'HOUSE', label: 'House seat', icon: Lock },
];

const toText = (minor: number) => (minor / 100).toFixed(2).replace(/\.00$/, '');

/** How far one press of an arrow button moves a block, in map units (the map is 1000 across). */
const NUDGE = 10;
/** How far one press of a turn button turns a block. */
const TURN_DEG = 15;

/** The new-block form, as typed. */
interface BlockForm {
  name: string;
  /** 'RECTANGLE', 'COPY:<block index>', or 'DRAWN' (the outline drawn on the map). */
  shape: string;
  rows: string;
  seats: string;
  categoryKey: string;
}

/**
 * Set inside another flow (the event wizard), the designer works on a draft that flow started:
 * no page header or links away, and publishing hands back instead of opening the space's page.
 */
export interface EmbeddedDesigner {
  title: string;
  description: string;
  /** After the layout is published. */
  onPublished: () => void;
  /** Leave the designer without publishing, for example to choose another shape. */
  onBack: () => void;
  backLabel: string;
}

/**
 * The full seat designer: blocks added, moved, resized, renamed and deleted; seats and rows added
 * and removed; any seat marked wheelchair, companion, house or blocked; prices; publish. Used on
 * its own page and, embedded, in the event wizard, so both offer exactly the same tools.
 */
export function LayoutDesigner({
  screenId,
  layoutId,
  embedded,
}: {
  screenId: string;
  layoutId: string;
  embedded?: EmbeddedDesigner;
}) {
  const qc = useQueryClient();
  const router = useRouter();
  const toast = useToast();
  const spaceHref = `/organizer/spaces/${screenId}`;
  const previewHref = `${spaceHref}/layouts/${layoutId}/preview`;

  const editorQ = useQuery({
    queryKey: ['layout-editor', layoutId],
    queryFn: () => api.theaterOps.layoutDocument(layoutId),
    // A draft being edited must not be replaced under the person by a background refetch.
    refetchOnWindowFocus: false,
    /*
      But opening it always reads the server's copy: the draft may have changed since it was
      last cached (the wizard writes new prices into it), and editing a stale copy would save
      the old prices back over the new ones.
    */
    staleTime: 0,
    refetchOnMount: 'always',
  });
  const spaceQ = useQuery({
    queryKey: ['space', screenId],
    queryFn: () => api.venues.space(screenId),
  });

  /* Only the copy fetched since this designer opened: never a cached one from before. */
  const loaded = editorQ.isFetchedAfterMount ? editorQ.data : undefined;
  const editable = !!loaded?.editable;
  const currency = venueCurrency(loaded?.country);
  const currencyCode = currency?.code ?? 'INR';
  const fmt = (minor: number) => money(minor, currencyCode);

  const [doc, setDoc] = useState<LayoutDocument | null>(null);
  const [savedJson, setSavedJson] = useState('');
  const [history, setHistory] = useState<LayoutDocument[]>([]);
  const [prices, setPrices] = useState<Record<string, string>>({});
  const [selected, setSelected] = useState<Set<string>>(new Set());
  // The seats card and its scrolling box, so choosing a block brings its seats into view.
  const seatsCardRef = useRef<HTMLDivElement>(null);
  const seatsScrollRef = useRef<HTMLDivElement>(null);
  const [active, setActive] = useState(0);
  const [tab, setTab] = useState<PanelTab>('selection');
  const [problems, setProblems] = useState<string[]>([]);
  const [publishing, setPublishing] = useState(false);
  const [addCount, setAddCount] = useState('1');
  const [size, setSize] = useState<{ rows: string; front: string }>({ rows: '', front: '' });
  const [splitAt, setSplitAt] = useState('');
  const [blockForm, setBlockForm] = useState<BlockForm | null>(null);
  /** The "add tables / add boxes" dialog, when open. */
  const [unitsKind, setUnitsKind] = useState<'TABLES' | 'BOXES' | null>(null);
  /** Corners placed so far while drawing a block; null when not drawing. */
  const [drawing, setDrawing] = useState<Pt[] | null>(null);
  /** Why the drawn outline cannot be used yet, said next to the drawing tools. */
  const [drawProblem, setDrawProblem] = useState<string | null>(null);
  /** The finished outline, while the person names and sizes the block drawn. */
  const [drawn, setDrawn] = useState<Pt[] | null>(null);

  // Starting to draw brings the whole map into view, with room below it (scroll-mb-24) for the
  // toast corner: on the first walk the last added block's toast covered the map's bottom-right
  // corner, and a corner tapped there landed on the toast instead.
  const isDrawing = !!drawing;
  useEffect(() => {
    if (!isDrawing) return;
    document
      .getElementById('layout-blocks-map')
      ?.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
  }, [isDrawing]);

  // Escape stops drawing, as it closes any other tool.
  useEffect(() => {
    if (!drawing) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setDrawing(null);
        setDrawProblem(null);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [drawing]);

  // Load (and reload after a save) from the server's copy.
  useEffect(() => {
    if (!loaded) return;
    setDoc(loaded.document);
    setSavedJson(JSON.stringify(loaded.document));
    setHistory([]);
    setPrices(
      Object.fromEntries(loaded.document.categories.map((c) => [c.key, toText(c.priceMinor)])),
    );
    setSelected(new Set());
  }, [loaded]);

  const dirty = !!doc && JSON.stringify(doc) !== savedJson;

  // Leaving with unsaved changes asks first, as any editor should.
  useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => {
      e.preventDefault();
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);

  const change = (next: LayoutDocument) => {
    if (!doc || next === doc) return;
    setHistory((h) => [...h.slice(-49), doc]);
    setDoc(next);
    setProblems([]);
  };
  const undo = () => {
    const previous = history[history.length - 1];
    if (!previous) return;
    setHistory((h) => h.slice(0, -1));
    setDoc(previous);
    setSelected(new Set());
    setPrices((p) => ({
      ...Object.fromEntries(previous.categories.map((c) => [c.key, toText(c.priceMinor)])),
      ...Object.fromEntries(
        Object.entries(p).filter(([k]) => !previous.categories.some((c) => c.key === k)),
      ),
    }));
  };

  const save = useMutation({
    mutationFn: async () => {
      if (!doc) throw new Error('Nothing to save.');
      const found = [...documentProblems(doc, prices), ...phase2Problems(doc)];
      if (found.length > 0) {
        setProblems(found);
        throw new Error(found[0]);
      }
      return api.theaterOps.saveLayoutDocument(layoutId, doc);
    },
    onSuccess: async () => {
      await qc.invalidateQueries({ queryKey: ['layout-editor', layoutId] });
      void qc.invalidateQueries({ queryKey: ['screen', screenId, 'layouts'] });
      void qc.invalidateQueries({ queryKey: ['layout-preview', layoutId] });
      toast.push('Draft saved.', 'success');
    },
    onError: (e) => setProblems((p) => (p.length > 0 ? p : [errorMessage(e)])),
  });

  /* Back to the wizard keeps the work: unsaved edits are saved to the draft first, and a
     failed save stays here with its message rather than losing the edits. */
  const goBack = async () => {
    if (!embedded) return;
    if (dirty) {
      try {
        await save.mutateAsync();
      } catch {
        return;
      }
    }
    embedded.onBack();
  };

  const publish = useMutation({
    mutationFn: async () => {
      if (dirty) await save.mutateAsync();
      return api.theaterOps.publishLayout(layoutId);
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['screen', screenId, 'layouts'] });
      if (embedded) {
        setPublishing(false);
        embedded.onPublished();
        return;
      }
      toast.push('Layout published. Sessions can use it now.', 'success');
      router.push(spaceHref);
    },
    onError: (e) => setProblems([errorMessage(e)]),
  });

  const cloneIt = useMutation({
    mutationFn: () => api.theaterOps.cloneLayout(layoutId),
    onSuccess: (created) => {
      void qc.invalidateQueries({ queryKey: ['screen', screenId, 'layouts'] });
      router.push(`${spaceHref}/layouts/${created.id}/edit`);
    },
    onError: (e) => setProblems([errorMessage(e)]),
  });

  const goPreview = async () => {
    if (dirty) {
      try {
        await save.mutateAsync();
      } catch {
        return;
      }
    }
    router.push(previewHref);
  };

  const sectioned = loaded?.layoutKind === 'SECTIONED';
  const counts = useMemo(() => (doc ? countLayoutDocument(doc) : null), [doc]);
  const refs = useMemo(() => [...selected].map(parseRef), [selected]);
  const used = useMemo(() => (doc ? usedCategoryKeys(doc) : new Set<string>()), [doc]);

  // The section the panel works on: the one the selection is in, else the chosen block.
  const selectionSections = new Set(refs.map((r) => r.s));
  const current = selectionSections.size === 1 ? [...selectionSections][0] : active;
  const section = doc?.sections[current];

  // Keep the size boxes in step with the section being looked at.
  useEffect(() => {
    if (!section) return;
    setSize({ rows: String(section.rows.length), front: String(seatsInRow(section.rows[0])) });
    setSplitAt('');
    // Recomputed when the section or its shape changes, not on every keystroke elsewhere.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [current, section?.rows.length, section && seatsInRow(section.rows[0])]);

  if (editorQ.isError) {
    return (
      <ErrorState message={errorMessage(editorQ.error)} onRetry={() => void editorQ.refetch()} />
    );
  }
  if (!loaded || !doc || !counts) return <Skeleton className="h-96 w-full" />;

  const spaceName = spaceQ.data?.name ?? 'Space';
  const sectionsShown = sectioned
    ? [Math.min(active, doc.sections.length - 1)]
    : doc.sections.map((_s, i) => i);
  const rowsSelected = [...new Set(refs.map((r) => `${r.s}:${r.r}`))].map((k) => {
    const [s, r] = k.split(':').map(Number);
    return { s, r };
  });
  const suggestedUsed = doc.categories.filter((c) => c.priceSuggested && used.has(c.key));
  const categoryName = (key: string) => doc.categories.find((c) => c.key === key)?.name ?? '';
  const seatsUsing = (key: string) =>
    doc.sections.reduce(
      (n, s) =>
        n +
        (s.categoryKey === key
          ? countLayoutRows(s.rows.filter((r) => !r.categoryKey && !r.categoryKeys)).seats
          : 0) +
        countLayoutRows(s.rows.filter((r) => r.categoryKey === key)).seats,
      0,
    );

  const blocksUsing = (key: string) =>
    doc.sections.filter(
      (s) =>
        (s.categoryKey === key && s.rows.some((r) => !r.categoryKey && !r.categoryKeys)) ||
        s.rows.some((r) => r.categoryKey === key || r.categoryKeys?.includes(key)),
    ).length;

  const venueSections: VenueSectionSummary[] = sectioned
    ? doc.sections.map((s, i) => {
        const n = countLayoutRows(s.rows).bookable;
        const category = doc.categories.find((c) => c.key === s.categoryKey);
        /* Every price in the block, so front rows priced on their own show as a range. */
        const keys = new Set<string>();
        for (const r of s.rows) {
          if (r.categoryKeys) r.categoryKeys.forEach((k) => keys.add(k));
          else keys.add(r.categoryKey ?? s.categoryKey);
        }
        if (keys.size === 0) keys.add(s.categoryKey);
        const prices = doc.categories.filter((c) => keys.has(c.key)).map((c) => c.priceMinor);
        const priceFrom = prices.length ? Math.min(...prices) : (category?.priceMinor ?? null);
        const priceTo = prices.length ? Math.max(...prices) : (category?.priceMinor ?? null);
        return {
          id: String(i),
          kind: 'SECTION',
          name: s.name,
          shape: s.shape,
          labelX: s.labelX,
          labelY: s.labelY,
          tier: s.tier,
          rotationDeg: s.rotationDeg,
          // Every block stays choosable here, even one with no seats left in it.
          availableCount: Math.max(1, n),
          totalCount: Math.max(1, n),
          priceMinorFrom: priceFrom,
          priceMinorTo: priceTo,
          // Painted in its category colour, live: change a block's category and it changes colour.
          colorHex: category?.colorHex ?? null,
          categoryName: category?.name ?? null,
        };
      })
    : [];

  const pickBlock = (index: number) => {
    setActive(index);
    setSelected(new Set());
    setTab('section');
    // The block's seats are drawn below the map: start them at their top-left and bring the card
    // into view, instead of leaving the organizer to hunt for them (a Tables block's seats sat
    // off screen under the map).
    window.requestAnimationFrame(() => {
      seatsScrollRef.current?.scrollTo({ top: 0, left: 0 });
      seatsCardRef.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    });
  };

  const focalShape = (loaded.focal.shape as Pt[] | null) ?? null;
  const overlapping = sectioned && section ? blockOverlaps(doc, current, loaded.focal) : [];

  /** The add-a-block form, filled from the block in view: "another one like this" is the usual ask. */
  const openBlockForm = () => {
    const like = doc.sections[current];
    const usage = new Map<string, number>();
    for (const s of doc.sections) usage.set(s.categoryKey, (usage.get(s.categoryKey) ?? 0) + 1);
    const commonest = [...usage.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
    setBlockForm({
      name: uniqueName(
        doc.sections.map((s) => s.name),
        'New block',
      ),
      shape: like?.shape && like.shape.length >= 3 ? `COPY:${current}` : 'RECTANGLE',
      rows: String(like?.rows.length ?? 5),
      seats: String(like ? seatsInRow(like.rows[0]) : 10),
      categoryKey: like?.categoryKey ?? commonest ?? doc.categories[0]?.key ?? '',
    });
  };
  const blockSpec = (form: BlockForm): NewBlock => ({
    name: form.name,
    shape:
      form.shape === 'DRAWN' && drawn
        ? { kind: 'DRAWN', points: drawn }
        : form.shape.startsWith('COPY:')
          ? { kind: 'COPY', of: Number(form.shape.slice(5)) }
          : { kind: 'RECTANGLE' },
    rows: Number(form.rows),
    seatsPerRow: Number(form.seats),
    categoryKey: form.categoryKey,
  });
  const blockFormProblem = blockForm ? newBlockProblem(doc, blockSpec(blockForm)) : null;
  const drawnForm = blockForm?.shape === 'DRAWN' && !!drawn;
  const drawnCovers = drawnForm && drawn ? outlineOverlaps(doc, drawn, loaded.focal) : [];
  const closeBlockForm = () => {
    setBlockForm(null);
    setDrawn(null);
  };
  const createBlock = () => {
    if (!blockForm || blockFormProblem) return;
    const { doc: next, index } = addBlock(doc, blockSpec(blockForm), focalShape);
    if (index < 0) return;
    change(next);
    setActive(index);
    setSelected(new Set());
    setTab('section');
    closeBlockForm();
    toast.push(
      drawnForm
        ? `Added ${blockForm.name.trim()} where you drew it. Drag it or use the arrows to move it.`
        : `Added ${blockForm.name.trim()}. Drag it on the map, or use the arrows under Place on the map, to put it where it is.`,
      'success',
    );
  };

  // -- Drawing a block ---------------------------------------------------------------------
  const startDrawing = () => {
    setDrawing([]);
    setDrawProblem(null);
    setSelected(new Set());
  };
  const stopDrawing = () => {
    setDrawing(null);
    setDrawProblem(null);
  };
  /** A finished outline: check it, then ask for the block's name, size and price. */
  const finishOutline = (points: Pt[]) => {
    const problem = drawnOutlineProblem(points);
    if (problem) {
      setDrawProblem(problem);
      return;
    }
    const usage = new Map<string, number>();
    for (const s of doc.sections) usage.set(s.categoryKey, (usage.get(s.categoryKey) ?? 0) + 1);
    const commonest = [...usage.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
    const suggested = suggestBlockSize(points, doc);
    setDrawing(null);
    setDrawProblem(null);
    setDrawn(points);
    setBlockForm({
      name: uniqueName(
        doc.sections.map((s) => s.name),
        'New block',
      ),
      shape: 'DRAWN',
      rows: String(suggested.rows),
      seats: String(suggested.seatsPerRow),
      categoryKey: commonest ?? doc.categories[0]?.key ?? '',
    });
  };
  const addCorner = (point: Pt) => {
    if (!drawing) return;
    const last = drawing[drawing.length - 1];
    if (last && sameCorner(last, point)) return;
    setDrawProblem(null);
    setDrawing([...drawing, point]);
  };

  const setPrice = (key: string, text: string) => {
    setPrices((p) => ({ ...p, [key]: text }));
    const n = Number(text);
    if (text.trim() !== '' && Number.isFinite(n) && n >= 0) {
      // Typing a price makes it the organizer's own, no longer a suggestion.
      change(updateCategory(doc, key, { priceMinor: Math.round(n * 100), priceSuggested: false }));
    }
  };

  const newCategoryFor = (s: number) => {
    const { doc: withNew, key } = addCategory(doc);
    setPrices((p) => ({ ...p, [key]: '' }));
    change(setSectionCategory(withNew, s, key));
  };

  const totals: { label: string; value: number; testid: string }[] = [
    { label: 'Bookable seats', value: counts.bookable, testid: 'bookable' },
    { label: 'Accessible places', value: counts.accessible, testid: 'accessible' },
    { label: 'Restricted view', value: counts.restricted, testid: 'restricted' },
    { label: 'House seats', value: counts.house, testid: 'house' },
    { label: 'Gaps and aisles', value: counts.aisles, testid: 'aisles' },
  ];

  return (
    <div className={`space-y-4 ${editable && selected.size > 0 ? 'pb-20 lg:pb-0' : ''}`}>
      <PageHeader
        title={embedded ? embedded.title : editable ? 'Edit seat layout' : 'Seat layout'}
        description={
          embedded
            ? embedded.description
            : `${doc.name}, version ${loaded.version} - ${editable ? 'Draft' : loaded.status === 'PUBLISHED' ? 'Published (frozen)' : 'Archived'}`
        }
        breadcrumbs={
          embedded
            ? undefined
            : [
                { label: 'Venues & seating', href: '/organizer/venues' },
                { label: spaceName, href: spaceHref },
                { label: editable ? 'Edit layout' : 'Layout' },
              ]
        }
        action={
          embedded && editable ? (
            <div className="flex flex-wrap gap-2">
              <Button
                variant="ghost"
                onClick={() => void goBack()}
                disabled={publish.isPending || save.isPending}
              >
                {embedded.backLabel}
              </Button>
              <Button
                variant="ghost"
                icon={Undo2}
                disabled={history.length === 0}
                onClick={undo}
                aria-label="Undo the last change"
              >
                Undo
              </Button>
              <Button
                loading={save.isPending}
                variant="outline"
                onClick={() => save.mutate()}
                data-testid="save-draft"
              >
                Save draft
              </Button>
              <Button onClick={() => setPublishing(true)} data-testid="designer-publish">
                Publish and use these seats
              </Button>
            </div>
          ) : editable ? (
            <div className="flex flex-wrap gap-2">
              <Button
                variant="ghost"
                icon={Undo2}
                disabled={history.length === 0}
                onClick={undo}
                aria-label="Undo the last change"
              >
                Undo
              </Button>
              <Button variant="outline" onClick={() => void goPreview()} disabled={save.isPending}>
                Preview as buyer
              </Button>
              <Button variant="outline" onClick={() => setPublishing(true)}>
                Publish
              </Button>
              <Button
                loading={save.isPending}
                onClick={() => save.mutate()}
                data-testid="save-draft"
              >
                Save draft
              </Button>
            </div>
          ) : (
            <div className="flex flex-wrap gap-2">
              <ButtonLink variant="outline" href={previewHref}>
                Preview as buyer
              </ButtonLink>
              <Button loading={cloneIt.isPending} onClick={() => cloneIt.mutate()}>
                Clone to change it
              </Button>
            </div>
          )
        }
      />

      {!editable ? (
        <p
          role="note"
          className="rounded-md border border-border bg-background-subtle px-3 py-2.5 text-brand-ui text-text-primary"
        >
          This layout is published, so it is frozen: sold seats point at it. Clone it to get a draft
          with everything kept, change the draft, then publish it.
        </p>
      ) : null}

      {/* The live totals: what the room sells, as it is being shaped. */}
      <div
        className="flex flex-wrap items-center gap-x-5 gap-y-1 rounded-md border border-border bg-background-surface px-3 py-2 text-brand-ui"
        data-testid="editor-totals"
        aria-live="polite"
      >
        {totals.map((t) => (
          <span key={t.testid} className="whitespace-nowrap text-text-secondary">
            {t.label}{' '}
            <strong className="tabular-nums text-text-primary" data-testid={`total-${t.testid}`}>
              {t.value.toLocaleString()}
            </strong>
          </span>
        ))}
        {editable ? (
          <span
            className={`ml-auto text-brand-meta font-medium ${dirty ? 'text-status-warning' : 'text-text-muted'}`}
            data-testid="save-state"
          >
            {dirty ? 'Unsaved changes' : 'All changes saved'}
          </span>
        ) : null}
      </div>

      {problems.length > 0 ? (
        <div role="alert" className="rounded-md bg-status-error/10 p-3 text-brand-ui">
          <ul className="list-disc space-y-0.5 pl-5">
            {problems.map((p) => (
              <li key={p}>{p}</li>
            ))}
          </ul>
        </div>
      ) : null}

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-[minmax(0,1fr)_22rem] [&>*]:min-w-0">
        <div className="space-y-4">
          {sectioned ? (
            <Card
              title="Blocks"
              padding="sm"
              action={
                editable ? (
                  <div className="flex flex-wrap justify-end gap-2">
                    <Button
                      size="sm"
                      variant="secondary"
                      icon={PenLine}
                      onClick={startDrawing}
                      disabled={!!drawing}
                    >
                      Draw a block
                    </Button>
                    <Button
                      size="sm"
                      variant="secondary"
                      icon={Plus}
                      onClick={openBlockForm}
                      disabled={!!drawing}
                    >
                      Add a block
                    </Button>
                    <Button
                      size="sm"
                      variant="secondary"
                      icon={Plus}
                      onClick={() => setUnitsKind('TABLES')}
                      disabled={!!drawing}
                    >
                      Add tables
                    </Button>
                    <Button
                      size="sm"
                      variant="secondary"
                      icon={Plus}
                      onClick={() => setUnitsKind('BOXES')}
                      disabled={!!drawing}
                    >
                      Add boxes
                    </Button>
                  </div>
                ) : undefined
              }
            >
              <div className="mb-3 max-w-xs">
                {/* The same choice as the map, for a keyboard, a phone, or a block too small to tap. */}
                <Select
                  id="block-pick"
                  label="Block"
                  value={String(Math.min(active, doc.sections.length - 1))}
                  onChange={(e) => pickBlock(Number(e.target.value))}
                >
                  {doc.sections.map((s, i) => (
                    <option key={i} value={i}>
                      {s.name}
                    </option>
                  ))}
                </Select>
              </div>
              {drawing ? (
                <div
                  className="mb-3 space-y-2 rounded-md border border-action-primary bg-background-subtle p-3 text-brand-ui"
                  data-testid="draw-tools"
                >
                  <p className="font-medium text-text-primary">Draw the new block on the map</p>
                  <p className="text-text-secondary">
                    Drag on the map to draw a rectangle. Or tap each corner of the shape, one after
                    the other, then tap the first corner again or choose Finish shape.
                  </p>
                  <p className="text-brand-meta text-text-muted" aria-live="polite">
                    <span data-testid="draw-corners">{drawing.length}</span>{' '}
                    {drawing.length === 1 ? 'corner' : 'corners'} placed.
                  </p>
                  {drawProblem ? (
                    <p
                      role="alert"
                      className="rounded-md bg-status-error/10 p-2.5 text-text-primary"
                      data-testid="draw-problem"
                    >
                      {drawProblem}
                    </p>
                  ) : null}
                  <div className="flex flex-wrap gap-2">
                    <Button
                      size="sm"
                      icon={Check}
                      disabled={drawing.length < 3}
                      onClick={() => finishOutline(drawing)}
                    >
                      Finish shape
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      icon={Undo2}
                      disabled={drawing.length === 0}
                      onClick={() => {
                        setDrawProblem(null);
                        setDrawing(drawing.slice(0, -1));
                      }}
                    >
                      Remove last corner
                    </Button>
                    <Button size="sm" variant="ghost" icon={X} onClick={stopDrawing}>
                      Cancel
                    </Button>
                  </div>
                </div>
              ) : null}
              {/* Small enough that the chosen block's seats sit just below it, not a page away. */}
              <div className="mx-auto max-w-md scroll-mb-24" id="layout-blocks-map">
                <VenueMap
                  focal={loaded.focal}
                  sections={venueSections}
                  onSelect={(id) => pickBlock(Number(id))}
                  formatPrice={fmt}
                  activeSectionId={String(Math.min(active, doc.sections.length - 1))}
                  availabilityLegend={false}
                  listWhenNarrow={false}
                  // The whole canvas, so a block can be moved into empty space.
                  frame="canvas"
                  draw={
                    drawing
                      ? {
                          points: drawing,
                          onCorner: addCorner,
                          onClose: () => finishOutline(drawing),
                          onRectangle: (from, to) => finishOutline(rectangleFromCorners(from, to)),
                        }
                      : undefined
                  }
                  onMoveBlock={
                    editable && !drawing
                      ? (id, dx, dy) => {
                          const index = Number(id);
                          change(moveBlock(doc, index, dx, dy));
                          if (index !== active) pickBlock(index);
                        }
                      : undefined
                  }
                />
              </div>
            </Card>
          ) : null}
          <div ref={seatsCardRef} className="scroll-mt-24 scroll-mb-24" data-testid="seats-card">
            <Card
              title={
                sectioned
                  ? `Seats in ${doc.sections[sectionsShown[0]]?.name ?? 'the block'}`
                  : 'Seats'
              }
              padding="sm"
              action={
                editable && !sectioned ? (
                  <div className="flex flex-wrap justify-end gap-2">
                    <Button
                      size="sm"
                      variant="secondary"
                      icon={Plus}
                      onClick={() => setUnitsKind('TABLES')}
                    >
                      Add tables
                    </Button>
                    <Button
                      size="sm"
                      variant="secondary"
                      icon={Plus}
                      onClick={() => setUnitsKind('BOXES')}
                    >
                      Add boxes
                    </Button>
                  </div>
                ) : undefined
              }
            >
              <p className="mb-3 text-brand-meta text-text-secondary">
                {editable
                  ? 'Click a seat to select it. Shift-click selects a range, dragging selects an area, a row letter selects the row. Arrow keys move; Shift and an arrow adds the next seat.'
                  : 'A published layout cannot be changed here.'}
              </p>
              {/* The room scrolls inside its card, never the page. */}
              <div ref={seatsScrollRef} className="max-h-[70vh] overflow-auto pb-2">
                <SeatGrid
                  doc={doc}
                  sections={sectionsShown}
                  selected={selected}
                  readOnly={!editable}
                  focalLabel={sectioned ? null : loaded.focal.label}
                  onChange={(next) => {
                    setSelected(next);
                    if (next.size > 0) setTab('selection');
                  }}
                />
              </div>
              <Legend doc={doc} fmt={fmt} />
            </Card>
          </div>
          <Card
            title={`How ${doc.sections[current]?.name ?? 'the block'} looks to buyers`}
            padding="sm"
          >
            <BlockPreview doc={doc} section={current} />
          </Card>
          <LandmarkPlan
            doc={doc}
            focal={{ label: loaded.focal.label, shape: loaded.focal.shape as Pt[] | null }}
            editable={editable}
            onChange={change}
          />
        </div>

        <div id="editor-panel-card" className="scroll-mt-4 lg:sticky lg:top-4 lg:self-start">
          <Card padding="sm">
            {editable ? (
              <div className="mb-3">
                <Input
                  id="layout-name"
                  label="Layout name"
                  hint="Shown to you, not to buyers."
                  value={doc.name}
                  onChange={(e) => change({ ...doc, name: e.target.value })}
                />
              </div>
            ) : null}
            <Tabs<PanelTab>
              id="editor-panel"
              label="What to change"
              value={tab}
              onChange={setTab}
              tabs={[
                { value: 'selection', label: 'Selected', count: selected.size },
                { value: 'section', label: sectioned ? 'Block' : 'Section' },
                { value: 'categories', label: 'Prices', count: doc.categories.length },
              ]}
            />

            <TabPanel tabsId="editor-panel" value="selection" selected={tab} className="space-y-4">
              {refs.length === 0 ? (
                <p className="text-brand-ui text-text-secondary">
                  Nothing selected. Select seats on the map to remove them, put them back, or mark
                  them as wheelchair spaces, companion seats, restricted view or house seats.
                </p>
              ) : (
                <>
                  <div>
                    <p
                      className="text-brand-ui font-medium text-text-primary"
                      data-testid="selection-summary"
                    >
                      {refs.length} selected
                    </p>
                    <p className="break-words text-brand-meta text-text-secondary">
                      {refs
                        .slice(0, 12)
                        .map((r) => seatName(doc, r))
                        .join(', ')}
                      {refs.length > 12 ? ` and ${refs.length - 12} more` : ''}
                    </p>
                  </div>
                  {editable ? (
                    <>
                      <div
                        className="grid grid-cols-1 gap-1.5"
                        role="group"
                        aria-label="Make the selection"
                      >
                        <Button
                          variant="outline"
                          size="sm"
                          icon={X}
                          className="justify-start"
                          onClick={() => change(setKinds(doc, refs, 'GAP'))}
                        >
                          Remove (leave a gap)
                        </Button>
                        {KIND_ACTIONS.map((a) => (
                          <Button
                            key={a.kind}
                            variant="outline"
                            size="sm"
                            icon={a.icon}
                            className="justify-start"
                            onClick={() => change(setKinds(doc, refs, a.kind))}
                          >
                            {a.label}
                          </Button>
                        ))}
                      </div>
                      <p className="text-brand-meta text-text-muted">
                        Remove leaves a gap that keeps the seat numbers beside it; Ordinary seat
                        puts a removed seat back. A house seat is held back at every session;
                        release it for one session from that session&apos;s seat map.
                      </p>
                      <div className="space-y-2 border-t border-border pt-3">
                        <p className="text-brand-ui font-medium text-text-primary">
                          Add seats to the end of{' '}
                          {rowsSelected.length === 1
                            ? `row ${doc.sections[rowsSelected[0].s].rows[rowsSelected[0].r].label}`
                            : `${rowsSelected.length} rows`}
                        </p>
                        <div className="flex items-end gap-2">
                          <Input
                            id="add-seats"
                            label="How many"
                            type="number"
                            min={1}
                            max={50}
                            value={addCount}
                            onChange={(e) => setAddCount(e.target.value)}
                          />
                          <Button
                            variant="secondary"
                            icon={Plus}
                            onClick={() => {
                              let next = doc;
                              for (const row of rowsSelected)
                                next = addSeatsToRow(next, row.s, row.r, Number(addCount) || 0);
                              change(next);
                            }}
                          >
                            Add
                          </Button>
                        </div>
                      </div>
                      <RowTools
                        doc={doc}
                        rows={rowsSelected}
                        idPrefix="sel"
                        scope={
                          rowsSelected.length === 1
                            ? `row ${doc.sections[rowsSelected[0].s].rows[rowsSelected[0].r].label}`
                            : `${rowsSelected.length} rows`
                        }
                        onChange={change}
                      />
                    </>
                  ) : null}
                  <Button variant="ghost" size="sm" onClick={() => setSelected(new Set())}>
                    Clear selection
                  </Button>
                </>
              )}
            </TabPanel>

            <TabPanel tabsId="editor-panel" value="section" selected={tab} className="space-y-4">
              {!section ? null : (
                <>
                  {!sectioned && doc.sections.length > 1 ? (
                    <Select
                      id="section-pick"
                      label="Section"
                      value={String(current)}
                      onChange={(e) => {
                        setActive(Number(e.target.value));
                        setSelected(new Set());
                      }}
                    >
                      {doc.sections.map((s, i) => (
                        <option key={i} value={i}>
                          {s.name}
                        </option>
                      ))}
                    </Select>
                  ) : null}
                  <Input
                    id="section-name"
                    label={sectioned ? 'Block name' : 'Section name'}
                    value={section.name}
                    disabled={!editable}
                    onChange={(e) => change(renameSection(doc, current, e.target.value))}
                  />
                  <div className="space-y-2">
                    <Select
                      id="section-category"
                      label="Ticket category"
                      value={section.categoryKey}
                      disabled={!editable}
                      hint={
                        sectionHasMixedCategories(section)
                          ? 'Some rows here have their own category. Choosing one here applies it to every row.'
                          : undefined
                      }
                      onChange={(e) => change(setSectionCategory(doc, current, e.target.value))}
                    >
                      {doc.categories.map((c) => (
                        <option key={c.key} value={c.key}>
                          {c.name} ({fmt(c.priceMinor)}
                          {c.priceSuggested ? ', suggested' : ''})
                        </option>
                      ))}
                    </Select>
                    {editable ? (
                      <>
                        <PriceInput
                          id="section-price"
                          label={`Price of ${categoryName(section.categoryKey)} (${currency?.symbol ?? currencyCode})`}
                          value={prices[section.categoryKey] ?? ''}
                          suggested={
                            !!doc.categories.find((c) => c.key === section.categoryKey)
                              ?.priceSuggested
                          }
                          onChange={(v) => setPrice(section.categoryKey, v)}
                          onAccept={() =>
                            change(
                              updateCategory(doc, section.categoryKey, { priceSuggested: false }),
                            )
                          }
                          hint={(() => {
                            const others = doc.sections.filter(
                              (s, i) => i !== current && s.categoryKey === section.categoryKey,
                            ).length;
                            return others > 0
                              ? `The same price for ${others} other ${sectioned ? 'block' : 'section'}${others === 1 ? '' : 's'} in this category.`
                              : undefined;
                          })()}
                        />
                        <Button
                          variant="ghost"
                          size="sm"
                          icon={Plus}
                          onClick={() => newCategoryFor(current)}
                        >
                          New category for this {sectioned ? 'block' : 'section'}
                        </Button>
                      </>
                    ) : null}
                  </div>

                  {editable && sectioned ? (
                    <div
                      className="space-y-2 border-t border-border pt-3"
                      data-testid="block-place"
                    >
                      <p className="text-brand-ui font-medium text-text-primary">
                        Place on the map
                      </p>
                      {section.shape && section.shape.length >= 3 ? (
                        <>
                          <div className="flex flex-wrap items-center gap-3">
                            <div
                              className="grid grid-cols-3 gap-1"
                              role="group"
                              aria-label="Move the block"
                            >
                              {(
                                [
                                  ['Move up', ArrowUp, 0, -NUDGE, 'col-start-2'],
                                  ['Move left', ArrowLeft, -NUDGE, 0, 'col-start-1'],
                                  ['Move right', ArrowRight, NUDGE, 0, 'col-start-3'],
                                  ['Move down', ArrowDown, 0, NUDGE, 'col-start-2'],
                                ] as const
                              ).map(([label, Icon, dx, dy, place]) => (
                                <Button
                                  key={label}
                                  variant="outline"
                                  size="sm"
                                  aria-label={label}
                                  title={label}
                                  className={place}
                                  onClick={() => change(moveBlock(doc, current, dx, dy))}
                                >
                                  <Icon className="h-4 w-4" aria-hidden />
                                </Button>
                              ))}
                            </div>
                            <div
                              className="flex flex-col gap-1"
                              role="group"
                              aria-label="Turn the block"
                            >
                              <Button
                                variant="outline"
                                size="sm"
                                icon={RotateCcw}
                                onClick={() => change(rotateBlock(doc, current, -TURN_DEG))}
                              >
                                Turn left
                              </Button>
                              <Button
                                variant="outline"
                                size="sm"
                                icon={RotateCw}
                                onClick={() => change(rotateBlock(doc, current, TURN_DEG))}
                              >
                                Turn right
                              </Button>
                            </div>
                          </div>
                          <p className="text-brand-meta text-text-muted">
                            Each arrow moves the block a little; each turn is {TURN_DEG} degrees.
                            You can also drag the block on the map. Angle now:{' '}
                            <span className="tabular-nums" data-testid="block-rotation">
                              {section.rotationDeg ?? 0}
                            </span>{' '}
                            degrees.
                          </p>
                          {overlapping.length > 0 ? (
                            <p
                              role="note"
                              className="rounded-md bg-status-warning/10 p-2.5 text-brand-meta text-text-primary"
                              data-testid="block-overlap"
                            >
                              This block covers {overlapping.join(', ')}. Buyers could not tap what
                              is underneath, so move it to empty space.
                            </p>
                          ) : null}
                        </>
                      ) : (
                        <>
                          <p className="text-brand-meta text-text-secondary">
                            This block is not on the map yet. Buyers can still choose it from the
                            list under the map.
                          </p>
                          <Button
                            variant="secondary"
                            size="sm"
                            icon={MapPin}
                            onClick={() => change(placeBlock(doc, current, focalShape))}
                          >
                            Put it on the map
                          </Button>
                        </>
                      )}
                    </div>
                  ) : null}

                  {editable ? (
                    <div className="space-y-2 border-t border-border pt-3">
                      <p className="text-brand-ui font-medium text-text-primary">Size</p>
                      <div className="grid grid-cols-2 gap-2">
                        <Input
                          id="block-rows"
                          label="Rows"
                          type="number"
                          min={1}
                          max={120}
                          value={size.rows}
                          onChange={(e) => setSize((v) => ({ ...v, rows: e.target.value }))}
                        />
                        <Input
                          id="block-front"
                          label="Seats in the front row"
                          type="number"
                          min={1}
                          max={200}
                          value={size.front}
                          onChange={(e) => setSize((v) => ({ ...v, front: e.target.value }))}
                        />
                      </div>
                      <Button
                        variant="secondary"
                        size="sm"
                        onClick={() =>
                          change(
                            setBlockSize(
                              doc,
                              current,
                              Number(size.rows) || 1,
                              Number(size.front) || 1,
                            ),
                          )
                        }
                      >
                        Apply size
                      </Button>
                      <p className="text-brand-meta text-text-muted">
                        Rows are added or removed at the back. A change to the front row changes
                        every row by the same number of seats.
                      </p>
                    </div>
                  ) : null}

                  {editable ? (
                    <>
                      <BlockLookTools doc={doc} s={current} onChange={change} />
                      <RowTools
                        doc={doc}
                        rows={rowsOfSection(doc, current)}
                        idPrefix="blk"
                        scope={`every ${(section.arrangement ?? 'ROWS') === 'ROWS' ? 'row' : 'one'} in ${section.name}`}
                        onChange={change}
                      />
                    </>
                  ) : null}

                  {editable && !sectioned ? (
                    <div className="space-y-2 border-t border-border pt-3">
                      <p className="text-brand-ui font-medium text-text-primary">Divide or join</p>
                      <div className="flex items-end gap-2">
                        <Select
                          id="split-at"
                          label="Start a new section at row"
                          value={splitAt}
                          onChange={(e) => setSplitAt(e.target.value)}
                        >
                          <option value="">Choose a row</option>
                          {section.rows.slice(1).map((r, i) => (
                            <option key={r.label} value={i + 1}>
                              {r.label}
                            </option>
                          ))}
                        </Select>
                        <Button
                          variant="secondary"
                          disabled={!splitAt}
                          onClick={() => {
                            change(splitSection(doc, current, Number(splitAt)));
                            setActive(current + 1);
                            setSelected(new Set());
                          }}
                        >
                          Split
                        </Button>
                      </div>
                      {doc.sections[current + 1] ? (
                        <div>
                          <Button
                            variant="outline"
                            size="sm"
                            disabled={!!mergeProblem(doc, current, sectioned)}
                            onClick={() => {
                              change(mergeWithNext(doc, current, sectioned));
                              setSelected(new Set());
                            }}
                          >
                            Join with {doc.sections[current + 1].name}
                          </Button>
                          {mergeProblem(doc, current, sectioned) ? (
                            <p className="mt-1 text-brand-meta text-text-muted">
                              {mergeProblem(doc, current, sectioned)}
                            </p>
                          ) : null}
                        </div>
                      ) : null}
                    </div>
                  ) : null}

                  {editable && doc.sections.length > 1 ? (
                    <div className="border-t border-border pt-3">
                      <Button
                        variant="ghost"
                        size="sm"
                        icon={Trash2}
                        className="text-status-error"
                        onClick={() => {
                          const name = section.name;
                          change(removeSection(doc, current));
                          setActive(Math.max(0, current - 1));
                          setSelected(new Set());
                          toast.push(`Removed ${name}. Undo puts it back.`, 'success');
                        }}
                      >
                        Remove this {sectioned ? 'block' : 'section'}
                      </Button>
                    </div>
                  ) : null}
                </>
              )}
            </TabPanel>

            <TabPanel tabsId="editor-panel" value="categories" selected={tab} className="space-y-3">
              <p className="text-brand-meta text-text-secondary">
                A ticket category is a price. Prices are in {currencyCode}, the currency of the
                venue&apos;s country.
              </p>
              <ul className="space-y-3" data-testid="category-list">
                {doc.categories.map((c) => {
                  const problem = removeCategoryProblem(doc, c.key);
                  const seats = seatsUsing(c.key);
                  return (
                    <li
                      key={c.key}
                      className="space-y-2 rounded-md border border-border p-2.5"
                      data-testid={`category-${c.name}`}
                    >
                      <div className="flex items-end gap-2">
                        <label className="flex shrink-0 flex-col gap-1 text-brand-meta text-text-secondary">
                          Colour
                          <input
                            type="color"
                            aria-label={`Colour of ${c.name}`}
                            disabled={!editable}
                            value={c.colorHex ?? '#64748B'}
                            onChange={(e) =>
                              change(
                                updateCategory(doc, c.key, {
                                  colorHex: e.target.value.toUpperCase(),
                                }),
                              )
                            }
                            className="h-11 w-11 cursor-pointer rounded-md border border-border-input bg-background-surface p-1"
                          />
                        </label>
                        <div className="min-w-0 flex-1">
                          <Input
                            id={`cat-name-${c.key}`}
                            label="Name"
                            value={c.name}
                            disabled={!editable}
                            onChange={(e) =>
                              change(updateCategory(doc, c.key, { name: e.target.value }))
                            }
                          />
                        </div>
                      </div>
                      <PriceInput
                        id={`cat-price-${c.key}`}
                        label={`Price (${currency?.symbol ?? currencyCode})`}
                        value={prices[c.key] ?? ''}
                        disabled={!editable}
                        suggested={c.priceSuggested}
                        onChange={(v) => setPrice(c.key, v)}
                        onAccept={() =>
                          change(updateCategory(doc, c.key, { priceSuggested: false }))
                        }
                      />
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-brand-meta text-text-muted">
                          {seats > 0
                            ? `In use: ${seats.toLocaleString()} seats in ${blocksUsing(c.key)} ${
                                sectioned ? 'block' : 'section'
                              }${blocksUsing(c.key) === 1 ? '' : 's'}`
                            : 'Not used by any seat yet'}
                        </span>
                        {/* Only an unused category can go: one in use would leave seats unpriced. */}
                        {editable && !problem ? (
                          <Button
                            variant="ghost"
                            size="sm"
                            icon={Trash2}
                            onClick={() => change(removeCategory(doc, c.key))}
                          >
                            Remove<span className="sr-only"> {c.name}</span>
                          </Button>
                        ) : null}
                      </div>
                    </li>
                  );
                })}
              </ul>
              {editable ? (
                <Button
                  variant="secondary"
                  size="sm"
                  icon={Plus}
                  onClick={() => {
                    const { doc: next, key } = addCategory(doc);
                    setPrices((p) => ({ ...p, [key]: '' }));
                    change(next);
                  }}
                >
                  Add a category
                </Button>
              ) : null}
            </TabPanel>
          </Card>
        </div>
      </div>

      {/*
        On a phone the panel sits below the room, so a tapped seat's actions were a long scroll
        away. A bar at the bottom says what is selected and jumps to them.
      */}
      {editable && selected.size > 0 ? (
        <div className="fixed inset-x-0 bottom-0 z-30 flex items-center justify-between gap-3 border-t border-border bg-background-surface px-4 py-3 shadow-lg lg:hidden">
          <span className="text-brand-ui font-medium text-text-primary">
            {selected.size} selected
          </span>
          <span className="flex gap-2">
            <Button variant="ghost" size="sm" onClick={() => setSelected(new Set())}>
              Clear
            </Button>
            <Button
              size="sm"
              onClick={() => {
                setTab('selection');
                document
                  .getElementById('editor-panel-card')
                  ?.scrollIntoView({ behavior: 'smooth', block: 'start' });
              }}
            >
              Change them
            </Button>
          </span>
        </div>
      ) : null}

      {blockForm ? (
        <Dialog
          open
          onClose={closeBlockForm}
          title={drawnForm ? 'The block you drew' : 'Add a block'}
          footer={
            <>
              <Button variant="outline" onClick={closeBlockForm}>
                Cancel
              </Button>

              <Button disabled={!!blockFormProblem} onClick={createBlock} data-testid="add-block">
                Add the block
              </Button>
            </>
          }
        >
          <div className="space-y-3 text-brand-ui">
            <Input
              id="new-block-name"
              label="Block name"
              value={blockForm.name}
              onChange={(e) => setBlockForm({ ...blockForm, name: e.target.value })}
            />
            {drawnForm && drawn ? (
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-text-secondary" data-testid="drawn-shape">
                  Shape: the outline you drew, with {drawn.length} corners. It stays where you drew
                  it.
                </p>
                <Button
                  variant="ghost"
                  size="sm"
                  icon={PenLine}
                  onClick={() => {
                    closeBlockForm();
                    startDrawing();
                  }}
                >
                  Draw again
                </Button>
              </div>
            ) : (
              <Select
                id="new-block-shape"
                label="Shape"
                hint="Copy a block's outline to match the rest of the room, or use a plain rectangle."
                value={blockForm.shape}
                onChange={(e) => setBlockForm({ ...blockForm, shape: e.target.value })}
              >
                <option value="RECTANGLE">Rectangle</option>
                {doc.sections.map((s, i) =>
                  s.shape && s.shape.length >= 3 ? (
                    <option key={i} value={`COPY:${i}`}>
                      Same shape as {s.name}
                    </option>
                  ) : null,
                )}
              </Select>
            )}
            <div className="grid grid-cols-2 gap-2">
              <Input
                id="new-block-rows"
                label="Rows"
                type="number"
                min={1}
                max={120}
                value={blockForm.rows}
                onChange={(e) => setBlockForm({ ...blockForm, rows: e.target.value })}
              />
              <Input
                id="new-block-seats"
                label="Seats in each row"
                type="number"
                min={1}
                max={200}
                value={blockForm.seats}
                onChange={(e) => setBlockForm({ ...blockForm, seats: e.target.value })}
              />
            </div>
            <Select
              id="new-block-category"
              label="Ticket category"
              value={blockForm.categoryKey}
              onChange={(e) => setBlockForm({ ...blockForm, categoryKey: e.target.value })}
            >
              {doc.categories.map((c) => (
                <option key={c.key} value={c.key}>
                  {c.name} ({fmt(c.priceMinor)})
                </option>
              ))}
            </Select>
            <p className="text-text-secondary">
              {Number(blockForm.rows) > 0 && Number(blockForm.seats) > 0
                ? `${(Number(blockForm.rows) * Number(blockForm.seats)).toLocaleString()} seats. `
                : ''}
              {drawnForm
                ? 'Rows and seats are suggested from the size you drew. The map is not to scale, so enter the real numbers.'
                : 'It goes on empty ground on the map; then drag it or use the arrows to put it in place.'}
            </p>
            {drawnCovers.length > 0 ? (
              <p
                role="note"
                className="rounded-md bg-status-warning/10 p-2.5"
                data-testid="drawn-overlap"
              >
                The shape covers {drawnCovers.join(', ')}. Buyers could not tap what is underneath.
                You can add it and move it, or draw again.
              </p>
            ) : null}
            {blockFormProblem ? (
              <p role="alert" className="rounded-md bg-status-error/10 p-2.5">
                {blockFormProblem}
              </p>
            ) : null}
          </div>
        </Dialog>
      ) : null}

      {unitsKind ? (
        <AddUnitsDialog
          doc={doc}
          kind={unitsKind}
          defaultCategoryKey={section?.categoryKey ?? doc.categories[0]?.key ?? ''}
          onClose={() => setUnitsKind(null)}
          onAdd={(units) => {
            const made = addUnits(doc, units, focalShape);
            if (made.index < 0) return;
            change(made.doc);
            setActive(made.index);
            setSelected(new Set());
            setTab('section');
            setUnitsKind(null);
            toast.push(
              `Added ${made.doc.sections[made.index].name}. Change how it is drawn under Block.`,
              'success',
            );
          }}
        />
      ) : null}

      {publishing ? (
        <Dialog
          open
          onClose={() => setPublishing(false)}
          title={`Publish ${doc.name}`}
          footer={
            <>
              <Button variant="outline" onClick={() => setPublishing(false)}>
                Cancel
              </Button>
              <Button loading={publish.isPending} onClick={() => publish.mutate()}>
                {suggestedUsed.length > 0 ? 'Confirm prices and publish' : 'Publish'}
              </Button>
            </>
          }
        >
          <div className="space-y-3 text-brand-ui">
            <p>
              Publishing freezes this layout: sessions can then use it, and to change it you clone
              it. {dirty ? 'Your unsaved changes are saved first.' : ''}
            </p>
            <p>
              Buyers can book <strong className="tabular-nums">{counts.bookable}</strong> seats
              {counts.accessible > 0 ? `, ${counts.accessible} of them accessible places` : ''}
              {counts.house > 0
                ? `. ${counts.house} house seats are held back at every session`
                : ''}
              .
            </p>
            <ul className="space-y-1 rounded-md border border-border p-2.5">
              {doc.categories
                .filter((c) => used.has(c.key))
                .map((c) => (
                  <li key={c.key} className="flex items-center justify-between gap-2">
                    <span>{c.name}</span>
                    <span className="tabular-nums">
                      {fmt(c.priceMinor)}
                      {c.priceSuggested ? <Badge tone="warning">Suggested</Badge> : null}
                    </span>
                  </li>
                ))}
            </ul>
            {suggestedUsed.length > 0 ? (
              <p role="note" className="rounded-md bg-status-warning/10 p-3">
                {suggestedUsed.map((c) => c.name).join(', ')}{' '}
                {suggestedUsed.length === 1 ? 'has a price' : 'have prices'} the template worked
                out, not one you typed. Publishing confirms{' '}
                {suggestedUsed.length === 1 ? 'it' : 'them'}. To change{' '}
                {suggestedUsed.length === 1 ? 'it' : 'them'}, cancel and use Prices.
              </p>
            ) : null}
            {problems.length > 0 ? (
              <p role="alert" className="rounded-md bg-status-error/10 p-3">
                {problems[0]}
              </p>
            ) : null}
          </div>
        </Dialog>
      ) : null}
    </div>
  );
}

/** A price box that says when its price is only a template's suggestion, and can accept it. */
function PriceInput({
  id,
  label,
  value,
  suggested,
  disabled,
  hint,
  onChange,
  onAccept,
}: {
  id: string;
  label: string;
  value: string;
  suggested: boolean;
  disabled?: boolean;
  hint?: string;
  onChange: (value: string) => void;
  onAccept: () => void;
}) {
  return (
    <div className="space-y-1.5">
      <Input
        id={id}
        label={label}
        type="number"
        min={0}
        step="0.01"
        inputMode="decimal"
        value={value}
        disabled={disabled}
        hint={hint}
        error={value.trim() === '' && !disabled ? 'Enter a price.' : undefined}
        onChange={(e) => onChange(e.target.value)}
      />
      {suggested ? (
        <div
          className="flex flex-wrap items-center gap-2 text-brand-meta"
          data-testid={`${id}-suggested`}
        >
          <Badge tone="warning">Suggested</Badge>
          <span className="text-text-secondary">Worked out by the template, not set by you.</span>
          {!disabled ? (
            <Button variant="ghost" size="sm" onClick={onAccept}>
              Keep this price
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/** What the colours and icons on the seats mean. */
function Legend({ doc, fmt }: { doc: LayoutDocument; fmt: (minor: number) => string }) {
  return (
    <div className="mt-3 flex flex-wrap gap-x-4 gap-y-1.5 border-t border-border pt-3 text-brand-meta text-text-secondary">
      {doc.categories.map((c) => (
        <span key={c.key} className="flex items-center gap-1.5">
          <span
            aria-hidden
            className="h-3 w-3 rounded-sm border-2"
            style={{ borderColor: c.colorHex ?? undefined }}
          />
          {c.name} {fmt(c.priceMinor)}
        </span>
      ))}
      {(
        [
          ['WHEELCHAIR', Accessibility],
          ['COMPANION', HandHeart],
          ['RESTRICTED_VIEW', EyeOff],
          ['HOUSE', Lock],
        ] as const
      ).map(([kind, Icon]) => (
        <span key={kind} className="flex items-center gap-1">
          <Icon className="h-3.5 w-3.5" aria-hidden />
          {SEAT_KIND_LABEL[kind]}
        </span>
      ))}
      <span className="flex items-center gap-1">
        <span aria-hidden className="h-3 w-3 rounded-sm border border-dashed border-border" />
        Removed (gap)
      </span>
    </div>
  );
}
