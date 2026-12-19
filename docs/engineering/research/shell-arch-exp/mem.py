#!/usr/bin/env python3
"""Measure phys_footprint (MiB) of a process tree via /usr/bin/footprint.
usage: mem.py <root_pid> [extra_pid ...]  -> prints per-process + total.
Also: mem.py --name <substr>  (all processes whose command contains substr)
"""
import subprocess, sys, re

def ps():
    out = subprocess.run(["ps", "-axo", "pid=,ppid=,rss=,command="], capture_output=True, text=True).stdout
    rows = []
    for line in out.splitlines():
        p = line.strip().split(None, 3)
        if len(p) == 4:
            rows.append((int(p[0]), int(p[1]), int(p[2]), p[3]))
    return rows

def tree(root, rows):
    kids = {}
    for pid, ppid, rss, cmd in rows:
        kids.setdefault(ppid, []).append(pid)
    res, st = [], [root]
    while st:
        x = st.pop(); res.append(x); st += kids.get(x, [])
    return res

def fp(pids):
    args = ["footprint", "-f", "bytes", "--noCategories"]
    for p in pids:
        args += ["-p", str(p)]
    out = subprocess.run(args, capture_output=True, text=True).stdout
    per = {}
    for line in out.splitlines():
        m = re.search(r"\[(\d+)\].*?Footprint:\s*(\d+)\s*B", line)
        if m:
            per[int(m.group(1))] = int(m.group(2))
    tot = re.search(r"Total Footprint:\s*(\d+)\s*B", out)
    return per, (int(tot.group(1)) if tot else sum(per.values())), out

if __name__ == "__main__":
    rows = ps()
    if sys.argv[1] == "--name":
        pids = [r[0] for r in rows if sys.argv[2] in r[3]]
    else:
        pids = tree(int(sys.argv[1]), rows) + [int(x) for x in sys.argv[2:]]
    per, tot, raw = fp(pids)
    cmd = {r[0]: r[3] for r in rows}
    rss = {r[0]: r[2] for r in rows}
    for p in pids:
        c = cmd.get(p, "?")
        t = re.search(r"--type=([\w-]+)", c)
        label = t.group(1) if t else c.split("/")[-1][:50]
        print(f"{p:>7} fp={per.get(p,0)/2**20:7.1f}MiB rss={rss.get(p,0)/1024:7.1f}MiB  {label}")
    print(f"TOTAL phys_footprint={tot/2**20:.1f} MiB  RSS-sum={sum(rss.get(p,0) for p in pids)/1024:.1f} MiB  nproc={len(pids)}")
    if not per:
        print(raw[:2000])
