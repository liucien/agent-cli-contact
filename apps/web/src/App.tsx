import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Background,
  Controls,
  Handle,
  Position,
  ReactFlow,
  addEdge,
  applyEdgeChanges,
  applyNodeChanges,
  type Connection,
  type Edge,
  type EdgeChange,
  type Node,
  type NodeChange,
  type NodeProps,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import { create } from "zustand";
import type { NodeInstance, WorktreeInfo } from "@acc/contracts";
import { sampleBlueprint } from "./blueprint";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";

/** 节点终端：PTY 接管视图，可看 agent TUI、可直接打字接管 */
function TerminalView({ terminalId }: { terminalId: string }) {
  const hostRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!hostRef.current) return;
    const term = new Terminal({ fontSize: 12, convertEol: true, scrollback: 5000 });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(hostRef.current);
    fit.fit();
    const ws = new WebSocket("ws://127.0.0.1:4317");
    ws.onopen = () => {
      ws.send(JSON.stringify({ kind: "terminal-attach", terminalId }));
      ws.send(JSON.stringify({ kind: "terminal-resize", terminalId, cols: term.cols, rows: term.rows }));
    };
    ws.onmessage = (event) => {
      const msg = JSON.parse(event.data as string) as { kind: string; terminalId?: string; data?: string };
      if (msg.kind === "terminal" && msg.terminalId === terminalId && msg.data) term.write(msg.data);
      if (msg.kind === "terminal-exit" && msg.terminalId === terminalId) term.write("\r\n[终端已退出]\r\n");
    };
    const onData = term.onData((data) => {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ kind: "terminal-input", terminalId, data }));
    });
    const onResize = () => {
      fit.fit();
      if (ws.readyState === WebSocket.OPEN)
        ws.send(JSON.stringify({ kind: "terminal-resize", terminalId, cols: term.cols, rows: term.rows }));
    };
    window.addEventListener("resize", onResize);
    return () => {
      window.removeEventListener("resize", onResize);
      onData.dispose();
      ws.close();
      term.dispose();
    };
  }, [terminalId]);
  return (
    <div
      ref={hostRef}
      style={{ height: 320, background: "#000", borderRadius: 8, padding: 6, marginTop: 8 }}
    />
  );
}

const DAEMON = "http://127.0.0.1:4317";

interface NodeData extends Record<string, unknown> {
  label: string;
  skillName: string;
  status?: string;
  round?: number;
}

type FlowNode = Node<NodeData>;

interface UiState {
  selectedNodeId: string | null;
  setSelectedNodeId: (id: string | null) => void;
}
const useUi = create<UiState>((set) => ({
  selectedNodeId: null,
  setSelectedNodeId: (id) => set({ selectedNodeId: id }),
}));

const statusColor: Record<string, string> = {
  running: "#2563eb",
  passed: "#16a34a",
  failed: "#dc2626",
  waiting_human: "#d97706",
  pending: "#6b7280",
  skipped: "#9ca3af",
};

function SkillNode({ data, selected }: NodeProps<FlowNode>) {
  const color = data.status ? statusColor[data.status] : "#374151";
  return (
    <div
      style={{
        border: `2px solid ${selected ? "#111827" : color}`,
        borderRadius: 10,
        padding: "10px 14px",
        background: "#fff",
        minWidth: 140,
        boxShadow: "0 1px 4px rgba(0,0,0,.12)",
      }}
    >
      <Handle type="target" position={Position.Left} />
      <div style={{ fontWeight: 600 }}>{data.label}</div>
      <div style={{ fontSize: 12, color: "#6b7280" }}>
        {data.skillName}
        {data.round ? ` · 第 ${data.round} 轮` : ""}
        {data.status ? ` · ${data.status}` : ""}
      </div>
      <Handle type="source" position={Position.Right} />
    </div>
  );
}

const nodeTypes = { skill: SkillNode };

function toFlowNodes(instances: NodeInstance[]): FlowNode[] {
  return sampleBlueprint.nodes.map((n) => {
    const latest = [...instances].reverse().find((i) => i.nodeId === n.id);
    return {
      id: n.id,
      type: "skill",
      position: n.position,
      data: { label: n.label, skillName: n.skillName, status: latest?.status, round: latest?.round },
    };
  });
}

function toFlowEdges(): Edge[] {
  return sampleBlueprint.edges.map((e) => ({
    id: e.id,
    source: e.source,
    target: e.target,
    label: e.kind === "loop" ? "不通过回" : undefined,
    animated: e.kind === "loop",
    style: e.kind === "loop" ? { stroke: "#dc2626", strokeDasharray: "6 4" } : undefined,
  }));
}

export default function App() {
  const [nodes, setNodes] = useState<FlowNode[]>(() => toFlowNodes([]));
  const [edges, setEdges] = useState<Edge[]>(() => toFlowEdges());
  const [worktrees, setWorktrees] = useState<WorktreeInfo[]>([]);
  const [worktreePath, setWorktreePath] = useState("");
  const [daemonOk, setDaemonOk] = useState(false);
  const [runId, setRunId] = useState<string | null>(null);
  const [instances, setInstances] = useState<NodeInstance[]>([]);
  const [message, setMessage] = useState("");
  const { selectedNodeId, setSelectedNodeId } = useUi();

  useEffect(() => {
    fetch(`${DAEMON}/health`)
      .then((r) => setDaemonOk(r.ok))
      .catch(() => setDaemonOk(false));
    fetch(`${DAEMON}/worktrees`)
      .then((r) => r.json())
      .then((list: WorktreeInfo[]) => {
        setWorktrees(list);
        if (list[0]) setWorktreePath(list[0].path);
      })
      .catch(() => undefined);
    const ws = new WebSocket("ws://127.0.0.1:4317");
    ws.onmessage = (event) => {
      const msg = JSON.parse(event.data as string) as { kind: string; instance?: NodeInstance };
      if (msg.kind === "instance" && msg.instance) {
        setInstances((prev) => {
          const rest = prev.filter((i) => i.id !== msg.instance!.id);
          return [...rest, msg.instance!];
        });
      }
    };
    return () => ws.close();
  }, []);

  useEffect(() => {
    setNodes((prev) =>
      prev.map((n) => {
        const latest = [...instances].reverse().find((i) => i.nodeId === n.id);
        return latest
          ? { ...n, data: { ...n.data, status: latest.status, round: latest.round } }
          : n;
      }),
    );
  }, [instances]);

  const onNodesChange = useCallback(
    (changes: NodeChange<FlowNode>[]) => setNodes((ns) => applyNodeChanges(changes, ns)),
    [],
  );
  const onEdgesChange = useCallback(
    (changes: EdgeChange[]) => setEdges((es) => applyEdgeChanges(changes, es)),
    [],
  );
  const onConnect = useCallback(
    (connection: Connection) => setEdges((es) => addEdge({ ...connection, id: `e-${Date.now()}` }, es)),
    [],
  );

  const autoLayout = useCallback(async () => {
    const { default: ELK } = await import("elkjs/lib/elk.bundled.js");
    const elk = new ELK();
    const graph = {
      id: "root",
      layoutOptions: { "elk.algorithm": "layered", "elk.direction": "RIGHT" },
      children: nodes.map((n) => ({ id: n.id, width: 170, height: 64 })),
      edges: edges
        .filter((e) => !e.animated)
        .map((e) => ({ id: e.id, sources: [e.source], targets: [e.target] })),
    };
    const layout = await elk.layout(graph);
    const positions = new Map((layout.children ?? []).map((c) => [c.id, { x: c.x ?? 0, y: c.y ?? 0 }]));
    setNodes((ns) => ns.map((n) => ({ ...n, position: positions.get(n.id) ?? n.position })));
  }, [nodes, edges]);

  const startRun = useCallback(async () => {
    setMessage("");
    const blueprint = {
      ...sampleBlueprint,
      nodes: sampleBlueprint.nodes.map((n) => ({
        ...n,
        position: nodes.find((fn) => fn.id === n.id)?.position ?? n.position,
      })),
    };
    const res = await fetch(`${DAEMON}/runs`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ blueprint, worktreePath }),
    });
    const run = (await res.json()) as { id?: string; error?: string };
    if (run.id) {
      setRunId(run.id);
      setInstances([]);
      setMessage(`运行已启动：${run.id}`);
    } else {
      setMessage(`启动失败：${run.error ?? res.status}`);
    }
  }, [nodes, worktreePath]);

  const releaseRun = useCallback(async () => {
    if (!runId) return;
    await fetch(`${DAEMON}/runs/${runId}/release`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ note: "用户中途放行" }),
    });
    setMessage("已中途放行，未通过项与豁免理由随 PR 带出");
  }, [runId]);

  const selected = useMemo(
    () => sampleBlueprint.nodes.find((n) => n.id === selectedNodeId),
    [selectedNodeId],
  );
  const selectedInstances = instances.filter((i) => i.nodeId === selectedNodeId);

  return (
    <div style={{ display: "flex", height: "100vh", fontFamily: "system-ui, sans-serif" }}>
      <aside style={{ width: 260, borderRight: "1px solid #e5e7eb", padding: 16, overflowY: "auto" }}>
        <h2 style={{ margin: "0 0 4px" }}>Agent 工作流蓝图</h2>
        <div style={{ fontSize: 12, color: daemonOk ? "#16a34a" : "#dc2626", marginBottom: 16 }}>
          daemon {daemonOk ? "已连接" : "未连接（先 pnpm dev:daemon）"}
        </div>
        <h3 style={{ margin: "12px 0 6px", fontSize: 14 }}>Worktree</h3>
        {worktrees.map((wt) => (
          <label key={wt.path} style={{ display: "block", fontSize: 13, marginBottom: 6, cursor: "pointer" }}>
            <input
              type="radio"
              name="worktree"
              checked={worktreePath === wt.path}
              onChange={() => setWorktreePath(wt.path)}
            />{" "}
            {wt.branch}
            <div style={{ color: "#6b7280", fontSize: 11, wordBreak: "break-all" }}>{wt.path}</div>
          </label>
        ))}
        <div style={{ display: "flex", gap: 8, marginTop: 16, flexWrap: "wrap" }}>
          <button onClick={startRun} disabled={!daemonOk}>
            运行蓝图
          </button>
          <button onClick={autoLayout}>一键整理</button>
          <button onClick={releaseRun} disabled={!runId}>
            中途提交 PR
          </button>
        </div>
        {message && <p style={{ fontSize: 13 }}>{message}</p>}
        <p style={{ fontSize: 12, color: "#6b7280", lineHeight: 1.6 }}>
          红色虚线是回边：Review/测试判定不通过时回到写代码重跑，默认自动循环；业务上允许存在的
          case 可豁免，或中途直接提交 PR。
        </p>
      </aside>
      <main style={{ flex: 1, position: "relative" }}>
        <ReactFlow
          nodes={nodes}
          edges={edges}
          nodeTypes={nodeTypes}
          onNodesChange={onNodesChange}
          onEdgesChange={onEdgesChange}
          onConnect={onConnect}
          onNodeClick={(_, node) => setSelectedNodeId(node.id)}
          onPaneClick={() => setSelectedNodeId(null)}
          fitView
        >
          <Background />
          <Controls />
        </ReactFlow>
        {selected && (
          <div
            style={{
              position: "absolute",
              right: 16,
              top: 16,
              width: 640,
              maxHeight: "calc(100% - 32px)",
              overflowY: "auto",
              background: "#fff",
              border: "1px solid #e5e7eb",
              borderRadius: 12,
              padding: 16,
              boxShadow: "0 8px 30px rgba(0,0,0,.15)",
            }}
          >
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <strong>{selected.label}</strong>
              <button onClick={() => setSelectedNodeId(null)}>关闭</button>
            </div>
            <p style={{ fontSize: 13, color: "#374151" }}>
              Skill：{selected.skillName}
              <br />
              执行 agent：{selected.agent.adapter}
              <br />
              插件绑定：{selected.bindings.length === 0 ? "无（插件后置）" : selected.bindings.length}
            </p>
            {selectedInstances.length === 0 && <p style={{ fontSize: 13 }}>尚未运行</p>}
            {selectedInstances.length > 0 && (
              <TerminalView
                key={selectedInstances[selectedInstances.length - 1].id}
                terminalId={selectedInstances[selectedInstances.length - 1].id}
              />
            )}
            {selectedInstances.map((inst) => (
              <div key={inst.id} style={{ borderTop: "1px solid #f3f4f6", paddingTop: 8, marginTop: 8 }}>
                <div style={{ fontSize: 13, fontWeight: 600 }}>
                  第 {inst.round} 轮 · {inst.status}
                </div>
                {inst.verdict && (
                  <div style={{ fontSize: 13 }}>
                    判定：{inst.verdict.pass ? "通过" : "不通过"} {inst.verdict.summary}
                    {inst.verdict.findings.map((f) => (
                      <div key={f.id} style={{ color: f.waived ? "#6b7280" : "#dc2626" }}>
                        [{f.severity}] {f.title}
                        {f.waived ? `（已豁免：${f.waiveReason ?? ""}）` : ""}
                      </div>
                    ))}
                  </div>
                )}
                {inst.output && (
                  <pre style={{ fontSize: 12, whiteSpace: "pre-wrap", color: "#374151" }}>{inst.output}</pre>
                )}
              </div>
            ))}
          </div>
        )}
      </main>
    </div>
  );
}
