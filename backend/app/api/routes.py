from fastapi import APIRouter, Depends, HTTPException, status, Query
from sqlalchemy.orm import Session
from typing import List, Dict, Any, Optional
from datetime import datetime, timedelta

from app.core.database import get_db
from app.core.security import get_current_worker_payload, verify_registration_token
from app.domain import models as domain_schemas
from app.adapters.database import models
from app.services.node_service import NodeService
from app.services.alert_service import AlertService

router = APIRouter()

# --- WORKER INGESTION ENDPOINTS ---

@router.post("/register", response_model=domain_schemas.NodeRegisterResponse)
async def register_node(request: domain_schemas.NodeRegisterRequest, db: Session = Depends(get_db)):
    """Registration endpoint for new worker nodes. Expects the pre-shared registration token."""
    if not verify_registration_token(request.token):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Invalid worker registration token"
        )
    return await NodeService.register_node(db, request)


@router.post("/heartbeat", status_code=status.HTTP_200_OK)
async def node_heartbeat(
    latency_ms: float = Query(0.0),
    db: Session = Depends(get_db),
    worker_payload: Dict[str, Any] = Depends(get_current_worker_payload)
):
    """Heartbeat validation endpoint for workers. Signed JWT required."""
    node_id = worker_payload.get("sub")
    await NodeService.receive_heartbeat(db, node_id, latency_ms)
    return {"status": "ok"}


@router.post("/metrics", status_code=status.HTTP_200_OK)
async def node_metrics(
    payload: domain_schemas.NodeMetricPayload,
    db: Session = Depends(get_db),
    worker_payload: Dict[str, Any] = Depends(get_current_worker_payload)
):
    """Metrics upload endpoint for workers. Signed JWT required."""
    node_id = worker_payload.get("sub")
    await NodeService.ingest_metrics(db, node_id, payload)
    return {"status": "ok"}


# --- DASHBOARD CONSUMER ENDPOINTS ---

@router.get("/cluster", response_model=domain_schemas.ClusterOverviewResponse)
def get_cluster_overview(db: Session = Depends(get_db)):
    """Computes aggregate cluster stats across all nodes."""
    nodes = db.query(models.Node).all()
    
    total_nodes = len(nodes)
    online_nodes = sum(1 for n in nodes if n.status == "online")
    offline_nodes = total_nodes - online_nodes
    manager_nodes = sum(1 for n in nodes if n.role == "manager")
    worker_nodes = sum(1 for n in nodes if n.role == "worker")
    
    total_cpu = sum(n.cpu_cores for n in nodes)
    total_mem = sum(n.total_memory for n in nodes)
    
    # Calculate status based on ratio of online nodes and open alerts
    active_critical_alerts = db.query(models.Alert).filter(
        models.Alert.resolved == False,
        models.Alert.severity == "critical"
    ).count()
    
    if online_nodes == 0:
        cluster_status = "degraded"
    elif offline_nodes > 0 or active_critical_alerts > 0:
        cluster_status = "warning"
    else:
        cluster_status = "healthy"
        
    return domain_schemas.ClusterOverviewResponse(
        total_nodes=total_nodes,
        online_nodes=online_nodes,
        offline_nodes=offline_nodes,
        manager_nodes=manager_nodes,
        worker_nodes=worker_nodes,
        total_cpu_cores=total_cpu,
        total_memory=total_mem,
        status=cluster_status
    )


@router.get("/nodes", response_model=List[domain_schemas.NodeResponse])
def get_nodes(db: Session = Depends(get_db)):
    """Lists all registered nodes in the database."""
    return db.query(models.Node).all()


@router.get("/nodes/{node_id}", response_model=domain_schemas.NodeResponse)
def get_node_by_id(node_id: str, db: Session = Depends(get_db)):
    """Retrieves metadata of a specific node."""
    node = db.query(models.Node).filter(models.Node.id == node_id).first()
    if not node:
        raise HTTPException(status_code=404, detail="Node not found")
    return node


@router.get("/containers")
def get_containers(db: Session = Depends(get_db)):
    """Gathers the latest container states from all online nodes by querying container history logs."""
    # Find active nodes
    active_nodes = db.query(models.Node).filter(models.Node.status == "online").all()
    active_node_ids = [n.id for n in active_nodes]
    
    if not active_node_ids:
        return []
        
    # We fetch the latest recorded status for each container.
    # Grouping logic using a subquery
    results = []
    for node in active_nodes:
        # Get distinct container IDs reported in the last 20 seconds for this node
        cutoff = datetime.utcnow() - timedelta(seconds=20)
        latest_records = db.query(models.ContainerHistory).filter(
            models.ContainerHistory.node_id == node.id,
            models.ContainerHistory.timestamp >= cutoff
        ).order_by(models.ContainerHistory.timestamp.desc()).all()
        
        # Deduplicate to show only the newest status per container
        seen = set()
        for record in latest_records:
            if record.container_id not in seen:
                seen.add(record.container_id)
                results.append({
                    "container_id": record.container_id,
                    "name": record.name,
                    "image": record.image,
                    "status": record.status,
                    "cpu_usage": record.cpu_usage,
                    "memory_usage": record.memory_usage,
                    "restart_count": record.restart_count,
                    "node_id": node.id,
                    "node_hostname": node.hostname,
                    "timestamp": record.timestamp.isoformat()
                })
    return results


@router.get("/alerts", response_model=List[domain_schemas.AlertResponse])
def get_alerts(
    unresolved_only: bool = Query(True), 
    limit: int = Query(50), 
    db: Session = Depends(get_db)
):
    """Retrieves node alerts, sorted by newest first."""
    query = db.query(models.Alert)
    if unresolved_only:
        query = query.filter(models.Alert.resolved == False)
    
    alerts = query.order_by(models.Alert.timestamp.desc()).limit(limit).all()
    
    # Enrich with hostnames
    enriched_alerts = []
    for a in alerts:
        node = db.query(models.Node).filter(models.Node.id == a.node_id).first()
        enriched_alerts.append(
            domain_schemas.AlertResponse(
                id=a.id,
                node_id=a.node_id,
                node_hostname=node.hostname if node else "unknown",
                type=a.type,
                severity=a.severity,
                message=a.message,
                timestamp=a.timestamp,
                resolved=a.resolved
            )
        )
    return enriched_alerts


@router.get("/history")
def get_node_history(
    node_id: str,
    limit: int = Query(30),
    db: Session = Depends(get_db)
):
    """Retrieves metric records for drawing timeseries charts."""
    history = db.query(models.MetricHistory).filter(
        models.MetricHistory.node_id == node_id
    ).order_by(models.MetricHistory.timestamp.desc()).limit(limit).all()
    
    # Reverse to return chronological order (oldest to newest) for Recharts
    history.reverse()
    
    return [
        domain_schemas.MetricHistoryItem.model_validate(item)
        for item in history
    ]
