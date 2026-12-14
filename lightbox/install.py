"""lightbox install <agent>: connect an agent to Lightbox (registers the Lightbox MCP server, `lightbox bridge mcp`).

  lightbox install claude-code [--scope user|local|project] [--yes]

Shows what it will change and asks first (--yes: don't ask). Afterwards, ask the agent e.g.
"Open my samplesheet /path/to/samplesheet.csv in Lightbox".
Each agent is one entry in AGENTS (a function that returns the plan); codex and claude-desktop come later.
"""
import argparse, re, shlex, shutil, subprocess, sys
from pathlib import Path

NAME = "lightbox"
EXAMPLE = 'Open my samplesheet /path/to/samplesheet.csv in Lightbox'


def server_command():
    """The command that starts the MCP server, with the absolute path of this installation's lightbox executable."""
    exe = Path(sys.argv[0])
    if exe.name == "lightbox" and exe.exists():
        return [str(exe.resolve()), "bridge", "mcp"]
    found = shutil.which("lightbox")
    if found:
        return [str(Path(found).resolve()), "bridge", "mcp"]
    return [str(Path(sys.executable).resolve()), "-m", "lightbox", "bridge", "mcp"]  # e.g. python -m lightbox


class Plan:
    """What install will do: steps of (description, command); run() runs them in order."""
    def __init__(self, agent):
        self.agent, self.steps, self.notes = agent, [], []

    def show(self):
        print(f"This will change the settings of {self.agent}:")
        for what, cmd in self.steps:
            print(f"  - {what}:\n      {shlex.join(cmd)}")
        for n in self.notes:
            print(f"  {n}")

    def run(self):
        for what, cmd in self.steps:
            r = subprocess.run(cmd, capture_output=True, text=True)
            if r.returncode != 0:
                sys.exit(f"failed: {shlex.join(cmd)}\n{(r.stderr or r.stdout).strip()}")


def claude_code(args):
    claude = shutil.which("claude")
    cmd = server_command()
    if not claude:
        sys.exit("Claude Code (the `claude` command) was not found. Install Claude Code, then run this again, "
                 f"or add Lightbox by hand:\n  claude mcp add --scope {args.scope} {NAME} -- {shlex.join(cmd)}")
    plan = Plan("Claude Code")
    have = subprocess.run([claude, "mcp", "get", NAME], capture_output=True, text=True)
    if have.returncode == 0:
        old_cmd = re.search(r"^\s*Command:\s*(.*)$", have.stdout, re.M)
        old_args = re.search(r"^\s*Args:\s*(.*)$", have.stdout, re.M)
        old = " ".join(x.group(1).strip() for x in (old_cmd, old_args) if x)
        scope = re.search(r"claude mcp remove \S+ -s (\w+)", have.stdout)
        if old == " ".join(cmd) and scope and scope.group(1) == args.scope:
            print(f"Claude Code already has the Lightbox MCP server ({old}); nothing to change.")
            return None
        plan.steps.append((f"remove the MCP server {NAME!r} it has now ({old or 'another command'})",
                           [claude, "mcp", "remove", NAME, "-s", scope.group(1) if scope else args.scope]))
    where = {"user": "for all your projects", "local": "for this folder only",
             "project": "for this project, in .mcp.json (shared with everyone using the project)"}[args.scope]
    plan.steps.append((f"add the MCP server {NAME!r} ({args.scope} scope: {where})",
                       [claude, "mcp", "add", "--scope", args.scope, NAME, "--", *cmd]))
    return plan


def not_yet(name, how):
    def f(args):
        sys.exit(f"lightbox install {name} is not supported yet. Add the MCP server by hand: {how}")
    return f


AGENTS = {
    "claude-code": claude_code,
    "codex": not_yet("codex", "see examples/codex_config.toml (command = the lightbox executable, args = [\"bridge\", \"mcp\"])"),
    "claude-desktop": not_yet("claude-desktop", "Settings > Developer > Edit Config, add under mcpServers: "
                              "\"lightbox\": {\"command\": \"<path of lightbox>\", \"args\": [\"bridge\", \"mcp\"]}"),
}


def main(argv=None):
    ap = argparse.ArgumentParser(prog="lightbox install", description="Connect an agent to Lightbox: registers the "
                                 "Lightbox MCP server (lightbox bridge mcp). Shows the changes and asks first.")
    ap.add_argument("agent", choices=sorted(AGENTS), help="claude-code (codex, claude-desktop: not supported yet)")
    ap.add_argument("--scope", choices=["user", "local", "project"], default="user",
                    help="claude-code: user (default, all your projects), local (this folder), project (.mcp.json)")
    ap.add_argument("-y", "--yes", action="store_true", help="don't ask")
    a = ap.parse_args(argv)
    plan = AGENTS[a.agent](a)
    if plan is None:
        return
    plan.show()
    if not a.yes:
        if not sys.stdin.isatty():
            sys.exit("Not changed (no terminal to ask in). Run again with --yes to apply.")
        if input("Continue? [y/N] ").strip().lower() not in ("y", "yes"):
            sys.exit("Not changed.")
    plan.run()
    print(f"Done. Restart {plan.agent} (or start a new session), then ask it e.g.:\n  {EXAMPLE}")


if __name__ == "__main__":
    main()
