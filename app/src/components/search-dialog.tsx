import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { IconMessage as MessageSquareIcon, IconFileSearch as TextSearchIcon } from "@tabler/icons-react";
import type { SearchHit } from "@server/protocol.ts";
import { api } from "@/lib/api";
import {
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command";
import { Command } from "@/components/ui/command";
import { openProject, select, useStore } from "@/lib/store";
import { projectTitle } from "@/lib/format";
import { AgentAvatar } from "@/components/agent-avatar";

export function SearchDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const { t } = useTranslation();
  const agents = useStore((s) => s.agents);
  const projects = useStore((s) => s.projects);
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<SearchHit[]>([]);
  useEffect(() => {
    if (!open) setQuery("");
  }, [open]);
  // Full-text search over all messages, debounced.
  useEffect(() => {
    const q = query.trim();
    if (q.length < 2) {
      setHits([]);
      return;
    }
    const timer = setTimeout(() => void api.search(q).then(setHits).catch(() => setHits([])), 200);
    return () => clearTimeout(timer);
  }, [query]);
  const go = (agentId: string, projectId?: string) => {
    select(projectId ? { agentId, projectId, tab: "chat" } : { agentId });
    onOpenChange(false);
  };
  return (
    <CommandDialog open={open} onOpenChange={onOpenChange} title={t("app.search")} description={t("search.placeholder")}>
      <Command>
        <CommandInput placeholder={t("search.placeholder")} value={query} onValueChange={setQuery} />
        <CommandList>
          <CommandEmpty>{t("search.empty")}</CommandEmpty>
          <CommandGroup heading={t("search.agents")}>
            {agents.map((agent) => (
              <CommandItem key={agent.id} value={`agent ${agent.name} ${agent.id}`} onSelect={() => go(agent.id)}>
                <AgentAvatar agent={agent} className="size-5 text-[10px]" />
                {agent.name}
              </CommandItem>
            ))}
          </CommandGroup>
          <CommandGroup heading={t("search.projects")}>
            {projects.map((project) => {
              const agent = agents.find((a) => a.id === project.agentId);
              return (
                <CommandItem
                  key={project.id}
                  value={`project ${projectTitle(project, t)} ${agent?.name ?? ""} ${project.id}`}
                  onSelect={() => go(project.agentId, project.id)}
                >
                  <MessageSquareIcon />
                  <span className="flex-1 truncate">{projectTitle(project, t)}</span>
                  <span className="ml-auto text-xs text-muted-foreground">{agent?.name}</span>
                </CommandItem>
              );
            })}
          </CommandGroup>
          {hits.length > 0 && (
            <CommandGroup heading={t("knowledge.searchMessages")}>
              {hits.map((hit) => {
                const project = projects.find((x) => x.id === hit.projectId);
                const agent = agents.find((a) => a.id === project?.agentId);
                return (
                  <CommandItem
                    key={hit.messageId}
                    // Always match: the server already filtered by the query.
                    value={`${query} ${hit.messageId}`}
                    onSelect={() => {
                      openProject(hit.projectId, hit.messageId);
                      onOpenChange(false);
                    }}
                  >
                    <TextSearchIcon />
                    <span className="flex min-w-0 flex-1 flex-col">
                      <span className="truncate text-xs">
                        {hit.snippet.replace(/[*`_]/g, "").split(/(\[[^\]]*\])/).map((piece, i) =>
                          piece.startsWith("[") ? (
                            <mark key={i} className="rounded bg-amber-500/25 px-0.5 text-foreground">
                              {piece.slice(1, -1)}
                            </mark>
                          ) : (
                            piece
                          ),
                        )}
                      </span>
                      <span className="truncate text-[11px] text-muted-foreground">
                        {agent?.name} · {project ? projectTitle(project, t) : ""}
                      </span>
                    </span>
                  </CommandItem>
                );
              })}
            </CommandGroup>
          )}
        </CommandList>
      </Command>
    </CommandDialog>
  );
}
