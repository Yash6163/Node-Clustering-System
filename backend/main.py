import asyncio
import logging
import socket
import datetime
from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from contextlib import asynccontextmanager

from app.core.config import settings
from app.core.logging import setup_logging
from app.core.database import engine, Base, SessionLocal
from app.core.redis import redis_client
from app.api.routes import router as api_router
from app.api.ws import router as ws_router

# Adapters & Services used in background loop
from app.adapters.metrics.docker_adapter import DockerSwarmAdapter
from app.services.node_service import NodeService
from app.services.alert_service import AlertService
from app.adapters.database import models
from app.domain import models as domain_schemas

# Initialize logging
setup_logging()
logger = logging.getLogger("clusterdash.main")

# Background monitoring task reference
background_monitor_task = None

async def monitor_cluster_loop():
    """Background thread runner that discovers swarm topology, reports manager metrics, and sweeps offline status."""
    logger.info("Starting background cluster monitor loop...")
    adapter = DockerSwarmAdapter()
    manager_node_id = "node-manager-local"
    
    # Identify local machine hostname
    local_hostname = socket.gethostname()
    
    while True:
        try:
            db = SessionLocal()
            try:
                # Run slow/blocking Docker and host OS system metrics calls in worker threads to avoid blocking the event loop
                swarm_nodes = await asyncio.to_thread(adapter.get_swarm_topology)
                node_metrics = await asyncio.to_thread(adapter.get_node_metrics)
                container_metrics = await asyncio.to_thread(adapter.get_container_metrics)

                # 1. Sync Swarm Nodes from Local Docker Socket (if Swarm is active)
                if swarm_nodes:
                    for s_node in swarm_nodes:
                        # Find or insert node in PostgreSQL
                        existing_node = db.query(models.Node).filter(models.Node.id == s_node["id"]).first()
                        if not existing_node:
                            new_n = models.Node(
                                id=s_node["id"],
                                hostname=s_node["hostname"],
                                ip_address=s_node["ip_address"],
                                role=s_node["role"],
                                status="online",  # Docker swarm state
                                os=s_node["os"],
                                kernel=s_node["kernel"],
                                arch=s_node["arch"],
                                docker_version=s_node["docker_version"],
                                cpu_cores=s_node["cpu_cores"],
                                total_memory=s_node["total_memory"]
                            )
                            db.add(new_n)
                            db.commit()
                            logger.info(f"Auto-detected Swarm Node: {s_node['hostname']} ({s_node['role']})")
                        else:
                            # Update existing swarm node info
                            existing_node.role = s_node["role"]
                            existing_node.ip_address = s_node["ip_address"]
                            existing_node.cpu_cores = s_node["cpu_cores"]
                            existing_node.total_memory = s_node["total_memory"]
                            existing_node.docker_version = s_node["docker_version"]
                            # Docker Swarm node state
                            if s_node["status"] == "ready":
                                # Don't override node agent status if worker daemon is active
                                if existing_node.status == "offline" and (datetime.datetime.utcnow() - existing_node.last_heartbeat).seconds < settings.NODE_OFFLINE_TIMEOUT_SECONDS:
                                    existing_node.status = "online"
                            elif s_node["status"] == "down":
                                existing_node.status = "offline"
                            
                            db.commit()
                else:
                    # Swarm is inactive: Register / Update local single node mock manager
                    existing_manager = db.query(models.Node).filter(models.Node.id == manager_node_id).first()
                    
                    if not existing_manager:
                        new_n = models.Node(
                            id=manager_node_id,
                            hostname=local_hostname,
                            ip_address="127.0.0.1",
                            role="manager",
                            status="online",
                            os="linux" if "linux" in node_metrics.keys() else "macos",
                            kernel="local",
                            arch="x86_64",
                            docker_version="unknown",
                            cpu_cores=1,
                            total_memory=1024 * 1024 * 1024 * 8  # Mock 8GB
                        )
                        db.add(new_n)
                        db.commit()
                        logger.info(f"Registered single mode local manager: {local_hostname}")
                
                # 2. Ingest Metrics for the local Manager node
                # Determine ID to write metrics under (prefer matching ID in Swarm if found, else manager_node_id)
                target_id = manager_node_id
                if swarm_nodes:
                    for sn in swarm_nodes:
                        if sn["hostname"] == local_hostname or sn["role"] == "manager":
                            target_id = sn["id"]
                            break
                            
                payload = domain_schemas.NodeMetricPayload(
                    cpu_usage=node_metrics["cpu_usage"],
                    memory_used=node_metrics["memory_used"],
                    memory_free=node_metrics["memory_free"],
                    disk_used=node_metrics["disk_used"],
                    disk_free=node_metrics["disk_free"],
                    net_send=node_metrics["net_send"],
                    net_recv=node_metrics["net_recv"],
                    uptime=node_metrics["uptime"],
                    containers=[domain_schemas.ContainerMetric(**c) for c in container_metrics]
                )
                
                # Ingest local manager node metrics directly
                await NodeService.ingest_metrics(db, target_id, payload)
                
                # 3. Sweep all nodes for offline heartbeat timeouts
                await AlertService.check_offline_nodes(db)
                
            except Exception as loop_db_err:
                logger.error(f"Error in monitoring loop sub-execution: {loop_db_err}")
            finally:
                db.close()
        except Exception as loop_err:
            logger.error(f"Fatal error in background loop: {loop_err}")
            
        await asyncio.sleep(settings.HEARTBEAT_INTERVAL_SECONDS)

@asynccontextmanager
async def lifespan(app: FastAPI):
    """Handles FastAPI startup and shutdown lifecycles."""
    # 1. Initialize Postgres Database Tables
    logger.info("Initializing Postgres tables...")
    Base.metadata.create_all(bind=engine)
    
    # 2. Connect to Redis
    logger.info("Initializing Redis client...")
    redis_client.connect()
    
    # 3. Spawn background monitoring loop
    global background_monitor_task
    background_monitor_task = asyncio.create_task(monitor_cluster_loop())
    
    yield
    
    # 4. Cleanup background task
    if background_monitor_task:
        background_monitor_task.cancel()
        try:
            await background_monitor_task
        except asyncio.CancelledError:
            logger.info("Background monitor loop cancelled successfully.")

# Create FastAPI instance
app = FastAPI(
    title=settings.PROJECT_NAME,
    lifespan=lifespan
)

# CORS configuration
if settings.BACKEND_CORS_ORIGINS:
    app.add_middleware(
        CORSMiddleware,
        allow_origins=[str(origin) for origin in settings.BACKEND_CORS_ORIGINS],
        allow_credentials=True,
        allow_methods=["*"],
        allow_headers=["*"],
    )

# Include Routers
app.include_router(api_router, prefix=settings.API_V1_STR)
app.include_router(ws_router)

@app.get("/")
def read_root():
    return {
        "app": settings.PROJECT_NAME,
        "status": "healthy",
        "api_docs": "/docs"
    }

if __name__ == "__main__":
    import uvicorn
    uvicorn.run("main:app", host="0.0.0.0", port=8000, reload=True)
