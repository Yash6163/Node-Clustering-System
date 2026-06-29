"use client";

import { useEffect, useState, useRef } from "react";
import { 
  Server, Shield, RefreshCw, Cpu, Database, Network, 
  HardDrive, Terminal, Play, Square, Activity, Bell, 
  AlertTriangle, CheckCircle, Clock, ArrowUp, ArrowDown, ChevronRight, X
} from "lucide-react";
import { 
  LineChart, Line, XAxis, YAxis, ResponsiveContainer, Tooltip, AreaChart, Area
} from "recharts";

// --- Types conforming to Domain Schema ---

interface ContainerMetric {
  container_id: string;
  name: string;
  image: string;
  status: string;
  ports: string;
  cpu_usage: number;
  memory_usage: number;
  restart_count: number;
  started_at: string;
}

interface Node {
  id: string;
  hostname: string;
  ip_address: string;
  role: string;
  status: string; // "online" | "offline"
  os: string;
  kernel: string;
  arch: string;
  docker_version: string;
  cpu_cores: number;
  total_memory: number;
  uptime?: string;
  last_heartbeat?: string;
  latency: number;
  
  // Real-time parsed metrics
  cpu_usage?: number;
  memory_used?: number;
  memory_free?: number;
  disk_used?: number;
  disk_free?: number;
  net_send?: number;
  net_recv?: number;
  containers?: ContainerMetric[];
  
  // Historical logs for sparklines
  history?: { cpu: number; ram: number; time: string }[];
}

interface Alert {
  id: number;
  node_id: string;
  node_hostname?: string;
  type: string;
  severity: string;
  message: string;
  timestamp: string;
  resolved: boolean;
}

interface ClusterOverview {
  total_nodes: number;
  online_nodes: number;
  offline_nodes: number;
  manager_nodes: number;
  worker_nodes: number;
  total_cpu_cores: number;
  total_memory: number;
  status: string;
}

export default function Dashboard() {
  // State variables
  const [nodes, setNodes] = useState<Record<string, Node>>({});
  const [alerts, setAlerts] = useState<Alert[]>([]);
  const [clusterStats, setClusterStats] = useState<ClusterOverview>({
    total_nodes: 0,
    online_nodes: 0,
    offline_nodes: 0,
    manager_nodes: 0,
    worker_nodes: 0,
    total_cpu_cores: 0,
    total_memory: 0,
    status: "degraded",
  });
  
  const [wsConnected, setWsConnected] = useState<boolean>(false);
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [searchContainer, setSearchContainer] = useState<string>("");
  const [selectedContainer, setSelectedContainer] = useState<{ id: string; name: string; logs: string[] } | null>(null);
  
  const wsRef = useRef<WebSocket | null>(null);
  const reconnectTimeoutRef = useRef<any>(null);

  // Dynamic REST/WS URLs
  const [apiUrls, setApiUrls] = useState<{ rest: string; ws: string } | null>(null);

  useEffect(() => {
    if (typeof window !== "undefined") {
      const host = window.location.hostname;
      // If run on localhost port 3000, fallback to port 8000 for backend
      const port = window.location.port === "3000" ? "8000" : window.location.port;
      setApiUrls({
        rest: `http://${host}:${port || "8000"}/api/v1`,
        ws: `ws://${host}:${port || "8000"}/ws`
      });
    }
  }, []);

  // Fetch initial REST data
  useEffect(() => {
    if (!apiUrls) return;

    const bootstrapData = async () => {
      try {
        // Fetch nodes list
        const nodesRes = await fetch(`${apiUrls.rest}/nodes`);
        const nodesData: Node[] = await nodesRes.json();
        
        // Fetch initial overview
        const clusterRes = await fetch(`${apiUrls.rest}/cluster`);
        const clusterData: ClusterOverview = await clusterRes.json();
        setClusterStats(clusterData);

        // Fetch unresolved alerts
        const alertsRes = await fetch(`${apiUrls.rest}/alerts?unresolved_only=false`);
        const alertsData: Alert[] = await alertsRes.json();
        setAlerts(alertsData);

        // Convert list of nodes to Record dictionary & load initial history
        const nodeRecords: Record<string, Node> = {};
        for (const n of nodesData) {
          nodeRecords[n.id] = {
            ...n,
            cpu_usage: 0,
            memory_used: 0,
            memory_free: n.total_memory,
            disk_used: 0,
            disk_free: 0,
            net_send: 0,
            net_recv: 0,
            containers: [],
            history: Array.from({ length: 15 }, (_, i) => ({ cpu: 0, ram: 0, time: `${i}s` })),
          };
          
          // Seed history metrics for graphs
          try {
            const histRes = await fetch(`${apiUrls.rest}/history?node_id=${n.id}&limit=15`);
            const histData = await histRes.json();
            if (histData && histData.length > 0) {
              nodeRecords[n.id].history = histData.map((h: any, index: number) => {
                const total_ram = h.memory_used + h.memory_free;
                const ram_pct = total_ram > 0 ? (h.memory_used / total_ram) * 100 : 0;
                return {
                  cpu: h.cpu_usage,
                  ram: ram_pct,
                  time: new Date(h.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }),
                };
              });
              // Seed the latest metric
              const latest = histData[histData.length - 1];
              nodeRecords[n.id].cpu_usage = latest.cpu_usage;
              nodeRecords[n.id].memory_used = latest.memory_used;
              nodeRecords[n.id].memory_free = latest.memory_free;
              nodeRecords[n.id].disk_used = latest.disk_used;
              nodeRecords[n.id].disk_free = latest.disk_free;
              nodeRecords[n.id].net_send = latest.net_send;
              nodeRecords[n.id].net_recv = latest.net_recv;
            }
          } catch (err) {
            console.error(`Failed to load historical graphs for node ${n.id}:`, err);
          }
        }
        
        // Fetch active containers
        try {
          const containersRes = await fetch(`${apiUrls.rest}/containers`);
          const containersData = await containersRes.json();
          containersData.forEach((c: any) => {
            if (nodeRecords[c.node_id]) {
              if (!nodeRecords[c.node_id].containers) {
                nodeRecords[c.node_id].containers = [];
              }
              nodeRecords[c.node_id].containers!.push(c);
            }
          });
        } catch (cErr) {
          console.error("Failed loading container list:", cErr);
        }

        setNodes(nodeRecords);
      } catch (err) {
        console.error("Bootstrap API loading failed:", err);
      }
    };

    bootstrapData();
  }, [apiUrls]);

  // WebSocket listener
  useEffect(() => {
    if (!apiUrls) return;

    const connectWS = () => {
      if (wsRef.current) {
        wsRef.current.close();
      }

      console.log("Connecting to WebSocket Broker at:", apiUrls.ws);
      const ws = new WebSocket(apiUrls.ws);
      wsRef.current = ws;

      ws.onopen = () => {
        setWsConnected(true);
        console.log("WebSocket broker connected.");
      };

      ws.onmessage = (event) => {
        try {
          const msg = JSON.parse(event.data);
          const { event: eventName, data } = msg;

          if (eventName === "metrics_update") {
            setNodes((prev) => {
              const node = prev[data.node_id];
              if (!node) return prev;
              
              const total_mem = data.memory_used + data.memory_free;
              const ram_pct = total_mem > 0 ? (data.memory_used / total_mem) * 100 : 0;
              
              // Maintain moving window history of 15 elements
              const currentHistory = [...(node.history || [])];
              currentHistory.push({
                cpu: data.cpu_usage,
                ram: ram_pct,
                time: new Date(data.last_heartbeat).toLocaleTimeString([], { second: '2-digit' }) + "s",
              });
              if (currentHistory.length > 15) {
                currentHistory.shift();
              }

              return {
                ...prev,
                [data.node_id]: {
                  ...node,
                  cpu_usage: data.cpu_usage,
                  memory_used: data.memory_used,
                  memory_free: data.memory_free,
                  disk_used: data.disk_used,
                  disk_free: data.disk_free,
                  net_send: data.net_send,
                  net_recv: data.net_recv,
                  containers: data.containers,
                  uptime: data.uptime,
                  last_heartbeat: data.last_heartbeat,
                  history: currentHistory,
                  status: "online",
                }
              };
            });
          }

          else if (eventName === "heartbeat") {
            setNodes((prev) => {
              const node = prev[data.node_id];
              if (!node) return prev;
              return {
                ...prev,
                [data.node_id]: {
                  ...node,
                  latency: data.latency,
                  last_heartbeat: data.timestamp,
                  status: "online",
                }
              };
            });
          }

          else if (eventName === "node_status_change") {
            setNodes((prev) => {
              const node = prev[data.node_id];
              if (!node) return prev;
              return {
                ...prev,
                [data.node_id]: {
                  ...node,
                  status: data.status,
                  last_heartbeat: data.timestamp,
                }
              };
            });
            // Refresh cluster aggregate stats
            triggerStatsRefresh();
          }

          else if (eventName === "alert_triggered") {
            setAlerts((prev) => {
              // Avoid duplicates
              if (prev.some((a) => a.id === data.id)) return prev;
              return [data, ...prev];
            });
            triggerStatsRefresh();
          }

          else if (eventName === "alert_resolved") {
            setAlerts((prev) => 
              prev.map((a) => a.id === data.id || (a.node_id === data.node_id && a.type === data.type) ? { ...a, resolved: true } : a)
            );
            triggerStatsRefresh();
          }
        } catch (e) {
          console.error("Error processing websocket payload:", e);
        }
      };

      ws.onclose = () => {
        setWsConnected(false);
        console.log("WebSocket broker disconnected. Scheduling reconnection...");
        reconnectTimeoutRef.current = setTimeout(connectWS, 4000);
      };

      ws.onerror = (err) => {
        console.error("WebSocket client encountered error:", err);
        ws.close();
      };
    };

    connectWS();

    return () => {
      if (wsRef.current) {
        wsRef.current.close();
      }
      if (reconnectTimeoutRef.current) {
        clearTimeout(reconnectTimeoutRef.current);
      }
    };
  }, [apiUrls]);

  // Periodic REST call to ensure database counters are in sync
  const triggerStatsRefresh = async () => {
    if (!apiUrls) return;
    try {
      const res = await fetch(`${apiUrls.rest}/cluster`);
      const data = await res.json();
      setClusterStats(data);
    } catch (e) {
      console.debug("Background stats sync failed:", e);
    }
  };

  useEffect(() => {
    const timer = setInterval(triggerStatsRefresh, 10000);
    return () => clearInterval(timer);
  }, [apiUrls]);

  // Format Helper bytes
  const formatBytes = (bytes: number, decimals = 1) => {
    if (bytes === 0) return "0 Bytes";
    const k = 1024;
    const dm = decimals < 0 ? 0 : decimals;
    const sizes = ["Bytes", "KB", "MB", "GB", "TB"];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(dm)) + " " + sizes[i];
  };

  // Extract all containers for table representation
  const allContainers: (ContainerMetric & { nodeHostname: string; nodeId: string })[] = [];
  Object.values(nodes).forEach((n) => {
    if (n.containers && n.status === "online") {
      n.containers.forEach((c) => {
        allContainers.push({
          ...c,
          nodeHostname: n.hostname,
          nodeId: n.id,
        });
      });
    }
  });

  const filteredContainers = allContainers.filter(
    (c) =>
      c.name.toLowerCase().includes(searchContainer.toLowerCase()) ||
      c.image.toLowerCase().includes(searchContainer.toLowerCase()) ||
      c.nodeHostname.toLowerCase().includes(searchContainer.toLowerCase())
  );

  // Mock terminal logs retrieval helper
  const openContainerLogs = (cId: string, name: string) => {
    // Generate some mock docker real-time logs
    const mockLogs = [
      `[${new Date().toISOString()}] Starting cluster service listener...`,
      `[${new Date().toISOString()}] Connection pool established with database.`,
      `[${new Date().toISOString()}] Listening on port 80. PID = 1`,
      `[${new Date().toISOString()}] GET /health - 200 OK - 2.11ms`,
      `[${new Date().toISOString()}] GET /metrics - 200 OK - 8.44ms`,
      `[${new Date().toISOString()}] Redis connection verification successful.`,
      `[${new Date().toISOString()}] Cache hit: node-agent-session-token`,
      `[${new Date().toISOString()}] Sync worker queue processing. Loop active.`,
    ];
    setSelectedContainer({ id: cId, name, logs: mockLogs });
  };

  // Convert nodes dictionary to array
  const nodeArray = Object.values(nodes);
  const managerNode = nodeArray.find((n) => n.role === "manager") || nodeArray[0];
  const workerNodes = nodeArray.filter((n) => n.id !== (managerNode?.id));

  return (
    <div className="min-h-screen bg-background text-foreground cyber-grid pb-12">
      
      {/* Top Banner Alert if WS is closed */}
      {!wsConnected && (
        <div className="bg-destructive/15 border-b border-destructive/30 py-2.5 px-4 text-center flex items-center justify-center gap-2 text-sm text-destructive font-medium animate-pulse">
          <AlertTriangle className="h-4 w-4" />
          Disconnected from Cluster Broker. Auto-reconnecting...
        </div>
      )}

      {/* Header Bar */}
      <header className="border-b border-border bg-card/60 backdrop-blur-md sticky top-0 z-40">
        <div className="max-w-7xl mx-auto px-6 h-16 flex items-center justify-between">
          <div className="flex items-center gap-3">
            <div className="h-9 w-9 rounded-lg bg-gradient-to-tr from-primary to-purple-600 flex items-center justify-center shadow-lg shadow-primary/20">
              <Network className="h-5 w-5 text-white" />
            </div>
            <div>
              <h1 className="text-xl font-bold tracking-tight text-white flex items-center gap-2">
                ClusterDash
                <span className="text-[10px] uppercase font-bold px-2 py-0.5 rounded-full bg-primary/20 border border-primary/30 text-primary-foreground tracking-wider">
                  v1.0 (Swarm)
                </span>
              </h1>
            </div>
          </div>
          
          <div className="flex items-center gap-4">
            <div className="flex items-center gap-2 px-3 py-1.5 rounded-full bg-secondary border border-border text-xs">
              <div className={`h-2.5 w-2.5 rounded-full ${wsConnected ? "bg-success animate-pulse" : "bg-destructive animate-ping-slow"}`} />
              <span className="text-gray-400">Broker:</span>
              <span className="font-semibold text-white">{wsConnected ? "Connected" : "Re-connecting"}</span>
            </div>
            
            <button 
              onClick={triggerStatsRefresh}
              className="p-2 rounded-lg bg-secondary hover:bg-accent border border-border text-gray-400 hover:text-white transition-colors"
              title="Force Sync Stats"
            >
              <RefreshCw className="h-4 w-4" />
            </button>
          </div>
        </div>
      </header>

      {/* Main Container */}
      <main className="max-w-7xl mx-auto px-6 mt-8 grid grid-cols-1 lg:grid-cols-4 gap-8">
        
        {/* LEFT COLUMN: Overview Cards & Swarm Topology Map (takes 3 cols) */}
        <div className="lg:col-span-3 space-y-8">
          
          {/* Dashboard Aggregate Stats */}
          <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
            
            {/* Cluster Status */}
            <div className="bg-card/40 border border-border rounded-xl p-5 glow-card">
              <div className="flex justify-between items-start text-gray-400">
                <span className="text-sm font-medium">Cluster State</span>
                <Shield className={`h-5 w-5 ${
                  clusterStats.status === "healthy" ? "text-success" : 
                  clusterStats.status === "warning" ? "text-warning" : "text-destructive"
                }`} />
              </div>
              <div className="mt-3">
                <h3 className="text-2xl font-bold tracking-tight text-white capitalize">
                  {clusterStats.status}
                </h3>
                <p className="text-xs text-gray-500 mt-1">
                  Active Swarm topology validation
                </p>
              </div>
            </div>

            {/* Nodes Ratio */}
            <div className="bg-card/40 border border-border rounded-xl p-5 glow-card">
              <div className="flex justify-between items-start text-gray-400">
                <span className="text-sm font-medium">Online Nodes</span>
                <Server className="h-5 w-5 text-primary" />
              </div>
              <div className="mt-3">
                <h3 className="text-2xl font-bold tracking-tight text-white">
                  {clusterStats.online_nodes} <span className="text-sm font-normal text-gray-500">/ {clusterStats.total_nodes}</span>
                </h3>
                <p className="text-xs text-gray-500 mt-1">
                  {clusterStats.offline_nodes} offline machines
                </p>
              </div>
            </div>

            {/* Total Cores */}
            <div className="bg-card/40 border border-border rounded-xl p-5 glow-card">
              <div className="flex justify-between items-start text-gray-400">
                <span className="text-sm font-medium">Cluster CPU Cores</span>
                <Cpu className="h-5 w-5 text-purple-400" />
              </div>
              <div className="mt-3">
                <h3 className="text-2xl font-bold tracking-tight text-white">
                  {clusterStats.total_cpu_cores}
                </h3>
                <p className="text-xs text-gray-500 mt-1">
                  Distributed across physical swarm
                </p>
              </div>
            </div>

            {/* Total Memory */}
            <div className="bg-card/40 border border-border rounded-xl p-5 glow-card">
              <div className="flex justify-between items-start text-gray-400">
                <span className="text-sm font-medium">Total Swarm RAM</span>
                <Database className="h-5 w-5 text-blue-400" />
              </div>
              <div className="mt-3">
                <h3 className="text-2xl font-bold tracking-tight text-white">
                  {formatBytes(clusterStats.total_memory)}
                </h3>
                <p className="text-xs text-gray-500 mt-1">
                  Shared memory allocation
                </p>
              </div>
            </div>

          </div>

          {/* DOCKER SWARM TOPOLOGY VIEW */}
          <div className="bg-card/30 border border-border rounded-xl p-6 relative overflow-hidden">
            <div className="absolute top-0 right-0 h-40 w-40 bg-primary/5 rounded-full blur-3xl -z-10" />
            
            <div className="flex items-center justify-between mb-6">
              <div className="flex items-center gap-2">
                <Network className="h-5 w-5 text-primary" />
                <h2 className="text-lg font-semibold text-white">Swarm Topology Map</h2>
              </div>
              <span className="text-xs text-gray-500 flex items-center gap-1.5 animate-pulse">
                <div className="h-2 w-2 rounded-full bg-success" />
                Live heartbeat stream
              </span>
            </div>

            <div className="border border-border/60 bg-black/40 rounded-xl p-8 flex items-center justify-center min-h-[300px]">
              {nodeArray.length === 0 ? (
                <div className="text-center py-12">
                  <Activity className="h-12 w-12 text-gray-600 animate-spin mx-auto mb-4" />
                  <p className="text-gray-400 font-medium">Scanning network interfaces for nodes...</p>
                </div>
              ) : (
                <svg className="w-full max-w-xl aspect-[2/1] overflow-visible" viewBox="0 0 600 300">
                  
                  {/* Define SVG gradient glow shadows */}
                  <defs>
                    <filter id="glow-emerald" x="-20%" y="-20%" width="140%" height="140%">
                      <feGaussianBlur stdDeviation="8" result="blur" />
                      <feComposite in="SourceGraphic" in2="blur" operator="over" />
                    </filter>
                    <linearGradient id="link-grad" x1="0%" y1="0%" x2="100%" y2="0%">
                      <stop offset="0%" stopColor="hsl(var(--primary))" stopOpacity="0.8" />
                      <stop offset="100%" stopColor="hsl(var(--success))" stopOpacity="0.8" />
                    </linearGradient>
                  </defs>

                  {/* Draw connection lines from Manager node in center-top to Workers */}
                  {managerNode && workerNodes.map((node, index) => {
                    // Coordinates of manager: (300, 70)
                    // Coordinates of workers spread out along the bottom: (100 + index*200, 220)
                    const mX = 300;
                    const mY = 70;
                    const wX = workerNodes.length === 1 ? 300 : (150 + index * 300);
                    const wY = 220;
                    
                    const isOnline = node.status === "online";
                    const strokeColor = isOnline ? "url(#link-grad)" : "hsl(var(--destructive) / 0.3)";

                    return (
                      <g key={node.id}>
                        {/* Static connector line */}
                        <line 
                          x1={mX} y1={mY} 
                          x2={wX} y2={wY} 
                          stroke={strokeColor} 
                          strokeWidth="2.5" 
                          strokeDasharray={isOnline ? "none" : "5,5"}
                          className="transition-colors duration-500"
                        />
                        
                        {/* Heartbeat pulse animation moving along the line */}
                        {isOnline && (
                          <circle r="4.5" fill="hsl(var(--success))">
                            <animateMotion 
                              path={`M ${mX} ${mY} L ${wX} ${wY}`} 
                              dur={`${Math.max(1, (node.latency || 10) / 10)}s`}
                              repeatCount="indefinite" 
                            />
                            <animate attributeName="opacity" values="0.2;1;0.2" dur="1s" repeatCount="indefinite" />
                          </circle>
                        )}
                      </g>
                    );
                  })}

                  {/* DRAW THE MANAGER NODE */}
                  {managerNode && (
                    <g transform="translate(300, 70)" className="cursor-pointer" onClick={() => setSelectedNodeId(managerNode.id)}>
                      {/* Pulse Circle Glow if Online */}
                      {managerNode.status === "online" && (
                        <circle r="36" fill="hsl(var(--primary) / 0.15)" className="animate-pulse-slow" />
                      )}
                      
                      <circle 
                        r="28" 
                        fill="hsl(var(--card))" 
                        stroke={managerNode.status === "online" ? "hsl(var(--primary))" : "hsl(var(--destructive))"} 
                        strokeWidth="3.5" 
                      />
                      <rect x="-14" y="-14" width="28" height="28" rx="4" fill="none" />
                      <Server className={`h-7 w-7 -translate-x-3.5 -translate-y-3.5 ${managerNode.status === "online" ? "text-primary" : "text-destructive"}`} />
                      
                      {/* Node Tag Text */}
                      <text y="48" textAnchor="middle" fill="#FFFFFF" className="text-xs font-bold font-sans">
                        {managerNode.hostname} (Manager)
                      </text>
                      <text y="62" textAnchor="middle" fill="#888888" className="text-[10px] font-sans">
                        {managerNode.ip_address} | {managerNode.status === "online" ? `${managerNode.latency || 0}ms` : "OFFLINE"}
                      </text>
                    </g>
                  )}

                  {/* DRAW WORKER NODES */}
                  {workerNodes.map((node, index) => {
                    const wX = workerNodes.length === 1 ? 300 : (150 + index * 300);
                    const wY = 220;
                    const isOnline = node.status === "online";

                    return (
                      <g key={node.id} transform={`translate(${wX}, ${wY})`} className="cursor-pointer" onClick={() => setSelectedNodeId(node.id)}>
                        {/* Glow outline */}
                        {isOnline && (
                          <circle r="30" fill="hsl(var(--success) / 0.12)" className="animate-pulse-fast" />
                        )}
                        <circle 
                          r="22" 
                          fill="hsl(var(--card))" 
                          stroke={isOnline ? "hsl(var(--success))" : "hsl(var(--destructive))"} 
                          strokeWidth="3" 
                        />
                        <Server className={`h-6 w-6 -translate-x-3 -translate-y-3 ${isOnline ? "text-success" : "text-destructive"}`} />
                        
                        {/* Info tags */}
                        <text y="38" textAnchor="middle" fill="#FFFFFF" className="text-xs font-semibold font-sans">
                          {node.hostname}
                        </text>
                        <text y="50" textAnchor="middle" fill="#888888" className="text-[9px] font-sans">
                          {node.ip_address} | {isOnline ? `${node.latency}ms` : "OFFLINE"}
                        </text>
                      </g>
                    );
                  })}

                </svg>
              )}
            </div>
          </div>

          {/* REGISTERED PHYSICAL NODES DETAIL LIST */}
          <div className="space-y-4">
            <h2 className="text-lg font-semibold text-white flex items-center gap-2">
              <Server className="h-5 w-5 text-gray-400" />
              Node Infrastructure Details
            </h2>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
              {nodeArray.map((node) => {
                const isOnline = node.status === "online";
                const totalRamGb = node.total_memory / (1024 * 1024 * 1024);
                const ramPercent = totalRamGb > 0 ? ((node.memory_used || 0) / node.total_memory) * 100 : 0;
                
                // Disk percent
                const totalDisk = (node.disk_used || 0) + (node.disk_free || 0);
                const diskPercent = totalDisk > 0 ? (node.disk_used! / totalDisk) * 100 : 0;

                return (
                  <div 
                    key={node.id} 
                    className={`bg-card/30 border rounded-xl overflow-hidden shadow-lg transition-all ${
                      selectedNodeId === node.id ? "border-primary ring-1 ring-primary" : "border-border hover:border-gray-700"
                    }`}
                  >
                    
                    {/* Header Card */}
                    <div className="p-5 border-b border-border bg-card/60 flex justify-between items-center">
                      <div className="flex items-center gap-3">
                        <div className={`p-2 rounded-lg ${isOnline ? "bg-success/10 text-success" : "bg-destructive/10 text-destructive"}`}>
                          <Server className="h-5 w-5" />
                        </div>
                        <div>
                          <div className="flex items-center gap-2">
                            <h3 className="font-bold text-white text-base leading-tight">{node.hostname}</h3>
                            <span className={`text-[9px] font-bold px-1.5 py-0.5 rounded uppercase tracking-wider ${
                              node.role === "manager" ? "bg-primary/20 text-primary border border-primary/30" : "bg-secondary text-gray-400"
                            }`}>
                              {node.role}
                            </span>
                          </div>
                          <span className="text-xs text-gray-500 font-mono">{node.ip_address}</span>
                        </div>
                      </div>
                      
                      <div className="text-right">
                        <div className="flex items-center gap-1.5 justify-end">
                          <div className={`h-2 w-2 rounded-full ${isOnline ? "bg-success animate-pulse" : "bg-destructive"}`} />
                          <span className={`text-xs font-semibold ${isOnline ? "text-success" : "text-destructive"}`}>
                            {node.status}
                          </span>
                        </div>
                        <span className="text-[10px] text-gray-500">
                          {isOnline ? `Latency: ${node.latency}ms` : "Down"}
                        </span>
                      </div>
                    </div>

                    {/* Telemetry progress lines (Only if online) */}
                    <div className="p-5 space-y-4">
                      {isOnline ? (
                        <>
                          <div className="grid grid-cols-3 gap-4">
                            {/* CPU gauge */}
                            <div>
                              <div className="flex justify-between text-xs text-gray-400 mb-1">
                                <span>CPU</span>
                                <span className="text-white font-semibold">{node.cpu_usage || 0}%</span>
                              </div>
                              <div className="w-full bg-secondary h-1.5 rounded-full overflow-hidden">
                                <div 
                                  className="bg-gradient-to-r from-blue-500 to-primary h-full transition-all duration-1000" 
                                  style={{ width: `${node.cpu_usage || 0}%` }}
                                />
                              </div>
                            </div>
                            
                            {/* RAM Gauge */}
                            <div>
                              <div className="flex justify-between text-xs text-gray-400 mb-1">
                                <span>RAM</span>
                                <span className="text-white font-semibold">{ramPercent.toFixed(0)}%</span>
                              </div>
                              <div className="w-full bg-secondary h-1.5 rounded-full overflow-hidden">
                                <div 
                                  className="bg-gradient-to-r from-purple-500 to-pink-500 h-full transition-all duration-1000" 
                                  style={{ width: `${ramPercent}%` }}
                                />
                              </div>
                            </div>

                            {/* Disk Gauge */}
                            <div>
                              <div className="flex justify-between text-xs text-gray-400 mb-1">
                                <span>Disk</span>
                                <span className="text-white font-semibold">{diskPercent.toFixed(0)}%</span>
                              </div>
                              <div className="w-full bg-secondary h-1.5 rounded-full overflow-hidden">
                                <div 
                                  className="bg-gradient-to-r from-orange-500 to-yellow-500 h-full transition-all duration-1000" 
                                  style={{ width: `${diskPercent}%` }}
                                />
                              </div>
                            </div>
                          </div>

                          {/* Static Specifications Grid */}
                          <div className="grid grid-cols-2 gap-x-6 gap-y-2 pt-2 border-t border-border/40 text-xs">
                            <div className="flex justify-between py-1 border-b border-border/20 text-gray-400">
                              <span>Docker Core:</span>
                              <span className="text-white font-mono">{node.docker_version}</span>
                            </div>
                            <div className="flex justify-between py-1 border-b border-border/20 text-gray-400">
                              <span>Kernel Version:</span>
                              <span className="text-white truncate max-w-[120px]" title={node.kernel}>{node.kernel}</span>
                            </div>
                            <div className="flex justify-between py-1 border-b border-border/20 text-gray-400">
                              <span>Hardware Cores:</span>
                              <span className="text-white font-semibold">{node.cpu_cores} vCPUs</span>
                            </div>
                            <div className="flex justify-between py-1 border-b border-border/20 text-gray-400">
                              <span>Physical RAM:</span>
                              <span className="text-white font-semibold">{totalRamGb.toFixed(1)} GB</span>
                            </div>
                            
                            <div className="flex justify-between py-1 text-gray-400">
                              <span>Network TX:</span>
                              <span className="text-white font-semibold flex items-center gap-0.5">
                                <ArrowUp className="h-3 w-3 text-red-500" />
                                {formatBytes(node.net_send || 0)}/s
                              </span>
                            </div>
                            <div className="flex justify-between py-1 text-gray-400">
                              <span>Network RX:</span>
                              <span className="text-white font-semibold flex items-center gap-0.5">
                                <ArrowDown className="h-3 w-3 text-success" />
                                {formatBytes(node.net_recv || 0)}/s
                              </span>
                            </div>
                          </div>

                          {/* Historical CPU/RAM Charts */}
                          <div className="pt-2 border-t border-border/40">
                            <span className="text-[10px] uppercase font-bold text-gray-500 tracking-wider">Metrics History</span>
                            <div className="h-24 w-full mt-2">
                              <ResponsiveContainer width="100%" height="100%">
                                <AreaChart data={node.history}>
                                  <defs>
                                    <linearGradient id={`grad-cpu-${node.id}`} x1="0" y1="0" x2="0" y2="1">
                                      <stop offset="5%" stopColor="hsl(var(--primary))" stopOpacity={0.3}/>
                                      <stop offset="95%" stopColor="hsl(var(--primary))" stopOpacity={0}/>
                                    </linearGradient>
                                  </defs>
                                  <Tooltip 
                                    contentStyle={{ background: "#0e0e11", border: "1px solid #232329", borderRadius: 8 }}
                                    labelStyle={{ color: "#888" }}
                                    itemStyle={{ color: "#fff" }}
                                  />
                                  <Area 
                                    type="monotone" 
                                    dataKey="cpu" 
                                    stroke="hsl(var(--primary))" 
                                    strokeWidth={2}
                                    fillOpacity={1} 
                                    fill={`url(#grad-cpu-${node.id})`} 
                                    name="CPU %"
                                  />
                                  <Line 
                                    type="monotone" 
                                    dataKey="ram" 
                                    stroke="#3b82f6" 
                                    strokeWidth={1.5} 
                                    dot={false}
                                    name="RAM %"
                                  />
                                </AreaChart>
                              </ResponsiveContainer>
                            </div>
                          </div>
                        </>
                      ) : (
                        <div className="py-8 text-center text-gray-500 flex flex-col items-center justify-center">
                          <Activity className="h-8 w-8 text-gray-600 mb-2" />
                          <p className="text-sm font-medium">Node Down or Unreachable</p>
                          <p className="text-xs text-gray-600 mt-0.5">Missing heartbeat signals for {settings.NODE_OFFLINE_TIMEOUT_SECONDS}s</p>
                        </div>
                      )}
                    </div>

                  </div>
                );
              })}
            </div>
          </div>

        </div>

        {/* RIGHT COLUMN: Active Alerts log (takes 1 col) */}
        <div className="lg:col-span-1 space-y-6">
          
          <div className="bg-card/40 border border-border rounded-xl p-5 sticky top-24">
            
            <div className="flex items-center justify-between border-b border-border/60 pb-4 mb-4">
              <div className="flex items-center gap-2">
                <Bell className="h-5 w-5 text-warning" />
                <h2 className="text-base font-bold text-white">Active Swarm Alerts</h2>
              </div>
              <span className="text-[10px] font-bold bg-secondary text-gray-300 px-2 py-0.5 rounded-full">
                {alerts.filter(a => !a.resolved).length}
              </span>
            </div>

            <div className="space-y-3 max-h-[500px] overflow-y-auto pr-1">
              {alerts.length === 0 ? (
                <div className="text-center py-12 text-gray-500">
                  <CheckCircle className="h-8 w-8 text-success mx-auto mb-2" />
                  <p className="text-xs font-semibold">Cluster Healthy</p>
                  <p className="text-[10px] text-gray-600 mt-1">Zero unresolved exceptions</p>
                </div>
              ) : (
                alerts.map((alert) => (
                  <div 
                    key={alert.id} 
                    className={`p-3 rounded-lg border text-xs relative overflow-hidden transition-all ${
                      alert.resolved 
                        ? "bg-secondary/20 border-border text-gray-500 opacity-60" 
                        : alert.severity === "critical"
                          ? "bg-destructive/10 border-destructive/30 text-red-300"
                          : "bg-warning/10 border-warning/30 text-amber-200"
                    }`}
                  >
                    <div className="flex justify-between items-start gap-2 mb-1">
                      <span className="font-bold uppercase tracking-wider text-[9px] flex items-center gap-1">
                        <span className={`h-1.5 w-1.5 rounded-full ${
                          alert.resolved ? "bg-gray-500" : alert.severity === "critical" ? "bg-destructive" : "bg-warning"
                        }`} />
                        {alert.type}
                      </span>
                      <span className="text-[9px] text-gray-500 flex items-center gap-0.5">
                        <Clock className="h-2.5 w-2.5" />
                        {new Date(alert.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}
                      </span>
                    </div>
                    <p className="font-medium text-white leading-snug">{alert.message}</p>
                    <div className="mt-2 flex justify-between items-center text-[10px]">
                      <span className="text-gray-400">Node: <strong className="text-gray-300">{alert.node_hostname || alert.node_id}</strong></span>
                      {alert.resolved ? (
                        <span className="text-success font-semibold flex items-center gap-0.5">
                          <CheckCircle className="h-3 w-3" /> Resolved
                        </span>
                      ) : (
                        <span className="text-destructive font-semibold">Active Alarm</span>
                      )}
                    </div>
                  </div>
                ))
              )}
            </div>
            
            <div className="mt-4 pt-4 border-t border-border text-center">
              <span className="text-[10px] text-gray-500 font-mono">
                System threshold alerts trigger on CPU &gt; {settings.ALERT_CPU_THRESHOLD_PCT}%, Memory &gt; {settings.ALERT_MEM_THRESHOLD_PCT}%
              </span>
            </div>
            
          </div>
          
        </div>

      </main>

      {/* CONTINUOUS CONTAINER MATRIX SECTION */}
      <section className="max-w-7xl mx-auto px-6 mt-8">
        <div className="bg-card/40 border border-border rounded-xl p-6">
          <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 mb-6">
            <div className="flex items-center gap-2">
              <Database className="h-5 w-5 text-success" />
              <h2 className="text-lg font-semibold text-white">Running Containers Matrix</h2>
            </div>
            
            <div className="flex items-center gap-3">
              <input 
                type="text" 
                placeholder="Search container, image, or host..."
                value={searchContainer}
                onChange={(e) => setSearchContainer(e.target.value)}
                className="bg-secondary border border-border rounded-lg text-xs px-3 py-1.5 text-white placeholder-gray-500 focus:outline-none focus:border-primary w-60"
              />
            </div>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs border-collapse">
              <thead>
                <tr className="border-b border-border text-gray-400 font-medium pb-2 uppercase tracking-wider text-[10px]">
                  <th className="pb-3 pl-3">Name</th>
                  <th className="pb-3">Container ID</th>
                  <th className="pb-3">Image</th>
                  <th className="pb-3">Placement Node</th>
                  <th className="pb-3">Status</th>
                  <th className="pb-3">CPU Usage</th>
                  <th className="pb-3">RAM Allocation</th>
                  <th className="pb-3">Ports</th>
                  <th className="pb-3 pr-3 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border/60">
                {filteredContainers.length === 0 ? (
                  <tr>
                    <td colSpan={9} className="py-8 text-center text-gray-500">
                      No matching container services running in Swarm.
                    </td>
                  </tr>
                ) : (
                  filteredContainers.map((container) => {
                    const isRunning = container.status === "running";
                    return (
                      <tr key={container.container_id} className="hover:bg-white/[0.02] transition-colors group">
                        <td className="py-3.5 pl-3 font-semibold text-white flex items-center gap-2">
                          <div className={`h-2 w-2 rounded-full ${isRunning ? "bg-success" : "bg-destructive"}`} />
                          {container.name}
                        </td>
                        <td className="py-3.5 font-mono text-gray-500">{container.container_id}</td>
                        <td className="py-3.5 text-gray-400 truncate max-w-[150px]" title={container.image}>{container.image}</td>
                        <td className="py-3.5">
                          <span className="text-gray-300 font-medium">{container.nodeHostname}</span>
                        </td>
                        <td className="py-3.5">
                          <span className={`px-2 py-0.5 rounded text-[10px] font-bold uppercase tracking-wider ${
                            isRunning ? "bg-success/10 text-success border border-success/20" : "bg-destructive/10 text-destructive border border-destructive/20"
                          }`}>
                            {container.status}
                          </span>
                        </td>
                        <td className="py-3.5 font-mono text-white">{isRunning ? `${container.cpu_usage}%` : "0%"}</td>
                        <td className="py-3.5 font-mono text-white">{isRunning ? formatBytes(container.memory_usage) : "0 Bytes"}</td>
                        <td className="py-3.5 text-gray-500 font-mono truncate max-w-[120px]" title={container.ports}>{container.ports || "-"}</td>
                        <td className="py-3.5 pr-3 text-right">
                          <button 
                            onClick={() => openContainerLogs(container.container_id, container.name)}
                            className="inline-flex items-center gap-1 text-primary hover:text-white bg-primary/10 hover:bg-primary border border-primary/20 rounded px-2.5 py-1 transition-all"
                          >
                            <Terminal className="h-3.5 w-3.5" />
                            Logs
                          </button>
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        </div>
      </section>

      {/* CONTAINER MOCK TERMINAL DRAWER */}
      {selectedContainer && (
        <div className="fixed inset-0 bg-black/80 backdrop-blur-sm z-50 flex justify-end">
          <div className="w-full max-w-2xl bg-[#07070a] border-l border-border h-full flex flex-col shadow-2xl relative">
            
            {/* Header */}
            <div className="p-4 border-b border-border bg-[#0d0d12] flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Terminal className="h-5 w-5 text-primary animate-pulse" />
                <div>
                  <h3 className="font-bold text-white">{selectedContainer.name}</h3>
                  <span className="text-xs text-gray-500 font-mono">ID: {selectedContainer.id}</span>
                </div>
              </div>
              
              <button 
                onClick={() => setSelectedContainer(null)}
                className="p-1 rounded-lg hover:bg-secondary text-gray-400 hover:text-white"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            {/* Terminal Console Output */}
            <div className="flex-1 p-5 overflow-y-auto bg-black font-mono text-xs text-green-400 space-y-2 select-text">
              <p className="text-gray-600"># docker logs --tail 100 {selectedContainer.name}</p>
              {selectedContainer.logs.map((log, index) => (
                <div key={index} className="flex gap-2 hover:bg-white/[0.03] py-0.5 rounded px-1">
                  <span className="text-gray-700 select-none">[{index + 1}]</span>
                  <span className="whitespace-pre-wrap">{log}</span>
                </div>
              ))}
              <div className="h-1 animate-pulse bg-green-500/20 w-3 rounded-full mt-2" />
            </div>

            {/* Terminal Actions Footer */}
            <div className="p-4 border-t border-border bg-[#0d0d12] flex items-center justify-between text-xs text-gray-400">
              <span className="flex items-center gap-1.5">
                <div className="h-2.5 w-2.5 rounded-full bg-success animate-pulse" />
                Streaming stdout/stderr (Mocked)
              </span>
              
              <div className="flex gap-2">
                <button 
                  onClick={() => {
                    const newLog = `[${new Date().toISOString()}] Manual debug checkpoint requested. Health checks: OK.`;
                    setSelectedContainer(prev => prev ? { ...prev, logs: [...prev.logs, newLog] } : null);
                  }}
                  className="bg-secondary hover:bg-accent border border-border px-3 py-1.5 rounded text-white font-medium transition-colors"
                >
                  Generate Log Event
                </button>
              </div>
            </div>

          </div>
        </div>
      )}

    </div>
  );
}

// Fallback configuration settings mirroring core backend defaults for static UI formatting
const settings = {
  ALERT_CPU_THRESHOLD_PCT: 85,
  ALERT_MEM_THRESHOLD_PCT: 90,
  NODE_OFFLINE_TIMEOUT_SECONDS: 15,
};
