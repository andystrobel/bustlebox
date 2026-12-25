import { isWebApp } from "@/lib/api";
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { IconArchive as ArchiveIcon, IconChevronRight as ChevronRightIcon, IconPlus as PlusIcon, IconSearch as SearchIcon, IconSettings as SettingsIcon } from "@tabler/icons-react";
import type { Agent, Project } from "@server/protocol.ts";
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupAction,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuAction,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarMenuSub,
  SidebarMenuSubButton,
  SidebarMenuSubItem,
  useSidebar,
} from "@/components/ui/sidebar";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Kbd } from "@/components/kbd";
import { AgentAvatar, WithStatus } from "@/components/agent-avatar";
import { StatusDot, dominantActivity } from "@/components/status-dot";
import { reorderAgents, reorderProjects, select, sortAgents, sortProjects, useStore } from "@/lib/store";
import { useInCall } from "@/components/voice/call-view";
import { DndContext, KeyboardSensor, MouseSensor, TouchSensor, closestCenter, useSensor, useSensors, type DragEndEvent } from "@dnd-kit/core";
import { SortableContext, arrayMove, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { restrictToParentElement, restrictToVerticalAxis } from "@dnd-kit/modifiers";
import { CSS } from "@dnd-kit/utilities";
import { formatElapsed, isUnread, projectTitle } from "@/lib/format";
import { cn } from "@/lib/utils";
import { ContextMenu, ContextMenuContent, ContextMenuTrigger } from "@/components/ui/context-menu";
import { ProjectDeleteDialog, ProjectMenuItems } from "@/components/project-menu";

/** Re-renders every second while something is running. */
function useNow(active: boolean): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active]);
  return now;
}

export function AppSidebar({
  onSearch,
  onNewAgent,
  onNewProject,
  onSettings,
}: {
  onSearch: () => void;
  onNewAgent: () => void;
  onNewProject: (agentId: string) => void;
  onSettings: () => void;
}) {
  const { t } = useTranslation();
  const unsorted = useStore((s) => s.agents);
  const agents = useMemo(() => sortAgents(unsorted), [unsorted]);
  const sensors = useSidebarSensors();
  const onDragEnd = ({ active, over }: DragEndEvent) => {
    dragEnded();
    if (!over || active.id === over.id) return;
    const ids = agents.map((a) => a.id);
    reorderAgents(arrayMove(ids, ids.indexOf(String(active.id)), ids.indexOf(String(over.id))));
  };
  const projects = useStore((s) => s.projects);
  const selection = useStore((s) => s.selection);
  const connection = useStore((s) => s.connection);
  const hubLabel = useStore((s) =>
    s.mode?.mode === "remote" ? (s.server?.hosts?.find((h) => h.local)?.name ?? "Hub") : t("app.thisMac"),
  );

  return (
    <Sidebar variant="inset">
      {/* Space for the macOS traffic lights (overlay title bar). */}
      {/* Empty strip next to the traffic lights: drag area. */}
      <div className="absolute inset-x-0 top-0 h-10" data-drag />
      <SidebarHeader className={cn("pt-11", isWebApp() && "pt-3")} data-drag>
        <SidebarMenu>
          <SidebarMenuItem>
            <SidebarMenuButton onClick={onSearch} className="text-muted-foreground">
              <SearchIcon />
              <span>{t("app.search")}</span>
              {/* No shortcut hint on touch screens: there is no keyboard to press it. */}
              <Kbd className="ml-auto pointer-coarse:hidden">⌘K</Kbd>
            </SidebarMenuButton>
          </SidebarMenuItem>
        </SidebarMenu>
      </SidebarHeader>
      <SidebarContent>
        <SidebarGroup className="group/agents">
          <SidebarGroupLabel>{t("sidebar.agents")}</SidebarGroupLabel>
          {/* Plus buttons appear on hover only on desktop; on phones there is no hover, so they always show (like the project plus). */}
          <SidebarGroupAction
            title={t("sidebar.newAgent")}
            onClick={onNewAgent}
            className={cn(agents.length > 0 && "transition-opacity md:opacity-0 md:group-hover/agents:opacity-100 md:focus-visible:opacity-100")}
          >
            <PlusIcon />
            <span className="sr-only">{t("sidebar.newAgent")}</span>
          </SidebarGroupAction>
          <SidebarMenu>
            <DndContext
              sensors={sensors}
              collisionDetection={closestCenter}
              modifiers={[restrictToVerticalAxis, restrictToParentElement]}
              onDragStart={dragStarted}
              onDragEnd={onDragEnd}
              onDragCancel={dragEnded}
            >
              <SortableContext items={agents.map((a) => a.id)} strategy={verticalListSortingStrategy}>
                {agents.map((agent) => (
                  <AgentEntry
                    key={agent.id}
                    agent={agent}
                    projects={projects.filter((tp) => tp.agentId === agent.id)}
                    selectedAgent={selection.agentId === agent.id}
                    selectedProjectId={selection.projectId}
                    onNewProject={() => onNewProject(agent.id)}
                  />
                ))}
              </SortableContext>
            </DndContext>
            {agents.length === 0 && (
              <SidebarMenuItem>
                <SidebarMenuButton onClick={onNewAgent} className="text-muted-foreground">
                  <PlusIcon />
                  <span>{t("sidebar.newAgent")}</span>
                </SidebarMenuButton>
              </SidebarMenuItem>
            )}
          </SidebarMenu>
        </SidebarGroup>
      </SidebarContent>
      <SidebarFooter>
        <SidebarMenu>
          <SidebarMenuItem>
            <div className="flex items-center gap-2 px-2 py-1 text-xs text-muted-foreground">
              <StatusDot activity={connection === "open" ? "idle" : connection === "connecting" ? "starting" : "error"} />
              <span className="truncate">{hubLabel}</span>
            </div>
          </SidebarMenuItem>
          <SidebarMenuItem>
            <SidebarMenuButton onClick={onSettings}>
              <SettingsIcon />
              <span>{t("app.settings")}</span>
            </SidebarMenuButton>
          </SidebarMenuItem>
        </SidebarMenu>
      </SidebarFooter>
    </Sidebar>
  );
}

/** When the last drag started or ended: the click that ends a drag must not fold an agent or open a project. */
let lastDragEnd = 0;
/** While something is dragged, a long press must not open the project's context menu. */
let dragActive = false;

function dragStarted(): void {
  dragActive = true;
  lastDragEnd = Date.now();
}

function dragEnded(): void {
  dragActive = false;
  lastDragEnd = Date.now();
}

/**
 * Mouse: a small move starts a drag, a plain click still works.
 * Touch: a long press starts it, so swiping keeps scrolling the sidebar.
 */
function useSidebarSensors() {
  return useSensors(
    useSensor(MouseSensor, { activationConstraint: { distance: 6 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 300, tolerance: 8 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );
}

const COLLAPSED_KEY = "bustlebox.sidebar.collapsedAgents";

function loadCollapsed(): Set<string> {
  try {
    return new Set(JSON.parse(localStorage.getItem(COLLAPSED_KEY) ?? "[]") as string[]);
  } catch {
    return new Set();
  }
}

/** Whether an agent's projects are folded away in the sidebar; kept across restarts. */
function useCollapsed(agentId: string): [boolean, () => void] {
  const [collapsed, setCollapsed] = useState(() => loadCollapsed().has(agentId));
  const toggle = () => {
    const all = loadCollapsed();
    if (all.has(agentId)) all.delete(agentId);
    else all.add(agentId);
    localStorage.setItem(COLLAPSED_KEY, JSON.stringify([...all]));
    setCollapsed(all.has(agentId));
  };
  return [collapsed, toggle];
}

function AgentEntry({
  agent,
  projects,
  selectedAgent,
  selectedProjectId,
  onNewProject,
}: {
  agent: Agent;
  projects: Project[];
  selectedAgent: boolean;
  selectedProjectId: string | null;
  onNewProject: () => void;
}) {
  const { t } = useTranslation();
  const [showArchive, setShowArchive] = useState(false);
  const [collapsed, toggleCollapsed] = useCollapsed(agent.id);
  const { general, active, archived } = useMemo(() => {
    const general = projects.find((tp) => tp.kind === "general");
    // "General" first, then the order the user dragged; new projects go to the end.
    const rest = sortProjects(projects.filter((tp) => tp.kind !== "general"));
    return {
      general,
      active: rest.filter((tp) => tp.status === "active"),
      archived: rest.filter((tp) => tp.status === "archived"),
    };
  }, [projects]);
  // A computer that is not connected shows the agent as offline (concept 3.2).
  const hostOnline = useStore((s) => s.server?.hosts?.find((h) => h.id === agent.hostId)?.online ?? true);
  // The agent's own activity in every project, also as a guest in another agent's project;
  // a guest working in one of its projects is that guest's activity, not this agent's.
  const ownActivity = useStore((s) =>
    dominantActivity(s.projects.map((tp) => tp.agentActivity?.[agent.id] ?? "idle")),
  );
  const activity = !hostOnline && ownActivity === "idle" ? "offline" : ownActivity;
  const inCall = useInCall(agent.id);
  const anyBusy = projects.some((tp) => tp.busySince !== null);
  const now = useNow(anyBusy);
  // A project marked as unread shows its dot right away, even while it is open.
  const readHold = useStore((s) => s.readHoldProjectId);
  const agentUnread = projects.some((tp) => (tp.id !== selectedProjectId || tp.id === readHold) && isUnread(tp));
  const [deleting, setDeleting] = useState<Project | null>(null);
  const { setOpenMobile } = useSidebar();
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id: agent.id });

  const projectItem = (project: Project, sortable = false) => {
    const selected = selectedProjectId === project.id;
    return (
      <ProjectItem
        key={project.id}
        project={project}
        sortable={sortable}
        selected={selected}
        unread={(!selected || readHold === project.id) && project.busySince === null && isUnread(project)}
        now={now}
        onOpen={() => {
          select({ agentId: agent.id, projectId: project.id, tab: "chat" });
          // On the phone the sidebar is a sheet: opening a project closes it.
          setOpenMobile(false);
        }}
        onDelete={() => setDeleting(project)}
      />
    );
  };
  // Dragging projects: only the active ones, inside this agent. Archived ones keep their order after them.
  const sensors = useSidebarSensors();
  const onProjectDragEnd = ({ active: dragged, over }: DragEndEvent) => {
    dragEnded();
    if (!over || dragged.id === over.id) return;
    const ids = active.map((p) => p.id);
    const moved = arrayMove(ids, ids.indexOf(String(dragged.id)), ids.indexOf(String(over.id)));
    reorderProjects(agent.id, [...moved, ...archived.map((p) => p.id)]);
  };

  return (
    <SidebarMenuItem
      ref={setNodeRef}
      style={{ transform: CSS.Translate.toString(transform), transition }}
      className={cn(isDragging && "relative z-10 rounded-md bg-sidebar opacity-90 shadow-md")}
    >
      <SidebarMenuButton
        {...attributes}
        {...listeners}
        isActive={selectedAgent && !selectedProjectId}
        // Clicking an agent folds its projects in or out; projects are opened directly. Dragging reorders.
        onClick={() => !dragActive && Date.now() - lastDragEnd > 250 && toggleCollapsed()}
        aria-expanded={!collapsed}
        // overflow-visible: the working bubble at the avatar may stick out of the row.
        className="group/agent overflow-visible font-medium"
      >
        <WithStatus status={activity} inCall={inCall}>
          <AgentAvatar agent={agent} className="size-6 text-[11px]" />
        </WithStatus>
        <span className="truncate">{agent.name}</span>
        <ChevronRightIcon
          className={cn(
            "size-3.5! shrink-0 text-muted-foreground opacity-0 transition group-hover/agent:opacity-100",
            !collapsed && "rotate-90",
          )}
          aria-hidden
        />
        {/* Open agents show new messages at the project; folded ones at the agent. */}
        {collapsed && agentUnread && !anyBusy && <span className="ml-auto mr-5 size-2 rounded-full bg-sky-500" aria-label={t("sidebar.unread")} />}
      </SidebarMenuButton>
      <SidebarMenuAction showOnHover title={t("sidebar.newProject")} onClick={onNewProject}>
        <PlusIcon />
        <span className="sr-only">{t("sidebar.newProject")}</span>
      </SidebarMenuAction>
      {!collapsed && <SidebarMenuSub className="mr-0 ml-5 pr-0 pl-[11px]">
        {general && projectItem(general)}
        <DndContext
          sensors={sensors}
          collisionDetection={closestCenter}
          modifiers={[restrictToVerticalAxis, restrictToParentElement]}
          onDragStart={dragStarted}
          onDragEnd={onProjectDragEnd}
          onDragCancel={dragEnded}
        >
          <SortableContext items={active.map((p) => p.id)} strategy={verticalListSortingStrategy}>
            {active.map((project) => projectItem(project, true))}
          </SortableContext>
        </DndContext>
        {archived.length > 0 && (
          <Collapsible open={showArchive} onOpenChange={setShowArchive}>
            <SidebarMenuSubItem>
              <CollapsibleTrigger nativeButton={false} render={<SidebarMenuSubButton className="text-muted-foreground" />}>
                <ChevronRightIcon className={showArchive ? "rotate-90 transition-transform" : "transition-transform"} />
                <ArchiveIcon />
                <span>
                  {t("sidebar.archived")} ({archived.length})
                </span>
              </CollapsibleTrigger>
            </SidebarMenuSubItem>
            <CollapsibleContent>{archived.map((project) => projectItem(project))}</CollapsibleContent>
          </Collapsible>
        )}
      </SidebarMenuSub>}
      {deleting && (
        <ProjectDeleteDialog project={deleting} open onOpenChange={(open) => !open && setDeleting(null)} />
      )}
    </SidebarMenuItem>
  );
}

function ProjectItem({
  project,
  sortable,
  selected,
  unread,
  now,
  onOpen,
  onDelete,
}: {
  project: Project;
  /** Active projects can be dragged; "General" and archived ones stay where they are. */
  sortable: boolean;
  selected: boolean;
  unread: boolean;
  now: number;
  onOpen: () => void;
  onDelete: () => void;
}) {
  const { t } = useTranslation();
  const [menuOpen, setMenuOpen] = useState(false);
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id: project.id, disabled: !sortable });
  return (
    <SidebarMenuSubItem
      ref={setNodeRef}
      style={{ transform: CSS.Translate.toString(transform), transition }}
      className={cn(isDragging && "relative z-10 rounded-md bg-sidebar opacity-90 shadow-md")}
    >
      {/* A long press on the phone either opens the menu (holding still) or drags (moving): never both. */}
      <ContextMenu open={menuOpen} onOpenChange={(open) => setMenuOpen(open && !dragActive)}>
        <ContextMenuTrigger
          render={
            <SidebarMenuSubButton
              {...(sortable ? attributes : {})}
              {...(sortable ? listeners : {})}
              isActive={selected}
              onClick={() => !dragActive && Date.now() - lastDragEnd > 250 && onOpen()}
              className={cn(
                "data-popup-open:bg-sidebar-accent",
                // Room for the badge on the right only when one is shown.
                (project.busySince !== null || unread || project.activity === "error") && "pr-14",
                // True Semibold for unread rows (the theme maps font-semibold to 500).
                unread && "font-[600] text-foreground",
              )}
            />
          }
        >
          <span className="truncate">{projectTitle(project, t)}</span>
          <span className="absolute right-2 flex items-center gap-1.5">
            {project.busySince !== null ? (
              <span
                className={cn(
                  "rounded-full px-1.5 py-px text-[10px] tabular-nums",
                  project.activity === "waiting_approval"
                    ? "bg-sky-500/15 text-sky-700 dark:text-sky-300"
                    : "bg-amber-500/15 text-amber-700 dark:text-amber-300",
                )}
                title={t(`activity.${project.activity}`)}
              >
                {formatElapsed(now - project.busySince)}
              </span>
            ) : unread ? (
              <span className="size-2 rounded-full bg-sky-500" aria-label={t("sidebar.unread")} />
            ) : project.activity === "error" ? (
              <StatusDot activity="error" />
            ) : null}
          </span>
        </ContextMenuTrigger>
        <ContextMenuContent>
          <ProjectMenuItems project={project} onDelete={onDelete} />
        </ContextMenuContent>
      </ContextMenu>
    </SidebarMenuSubItem>
  );
}
