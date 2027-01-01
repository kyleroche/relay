import { board } from "@relay/core";
import { Alert } from "@/components/alert";
import { cn } from "@/lib/utils";

/** What the watch found wrong with the workers, each with the command that fixes it (docs/OFFICE.md). Nothing when all is well. */
export function FleetProblems({ problems, className }: { problems: readonly board.FleetProblem[]; className?: string }) {
  if (problems.length === 0) return null;
  return (
    <ul className={cn("flex flex-col gap-2", className)}>
      {problems.map((p) => (
        <li key={p.key}>
          <Alert tone={p.severity === "bad" ? "bad" : "warn"}>
            {p.summary} <span className="text-muted-foreground">Fix:</span> <span className="font-mono text-xs">{p.fix}</span>
          </Alert>
        </li>
      ))}
    </ul>
  );
}
