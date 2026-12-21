from contextlib import asynccontextmanager
from fastapi import FastAPI, Request
from fastapi.exception_handlers import request_validation_exception_handler
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from app.analytics.api import router as analytics_router
from app.api.claude_code import router as claude_code_router
from app.api.routes import router as api_router, start_auto_polling, stop_auto_polling, stop_initial_polls
from app.api.t3_code import router as t3_code_router
from app.core.config import settings
from app.datasources.api import router as datasources_router
from app.datasources.scheduler import start_data_source_polling, stop_data_source_polling
from app.t3code.manager import manager as t3_manager


@asynccontextmanager
async def lifespan(app: FastAPI):
    start_auto_polling()
    start_data_source_polling()
    t3_manager.start()
    try:
        yield
    finally:
        await t3_manager.stop()
        await stop_initial_polls()
        await stop_data_source_polling()
        await stop_auto_polling()


app = FastAPI(title=settings.app_name, lifespan=lifespan)
app.add_middleware(
    CORSMiddleware,
    allow_origins=settings.cors_origins,
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.exception_handler(RequestValidationError)
async def validation_error(request: Request, exc: RequestValidationError):
    # Pydantic's default errors echo the offending input, sometimes the entire
    # body. Provider configs and browser callbacks can contain OAuth secrets.
    path = request.url.path.removeprefix(settings.api_v1_prefix)
    if request.method in {"POST", "PATCH"} and (
        path in {"/configs", "/t3-connections"} or path.startswith(("/configs/", "/codex/oauth/", "/t3-connections/"))
    ):
        return JSONResponse(
            status_code=422,
            content={
                "detail": [
                    {"type": error["type"], "loc": error["loc"], "msg": "Invalid input"} for error in exc.errors()
                ]
            },
        )
    return await request_validation_exception_handler(request, exc)


@app.get("/health")
async def health():
    return {"status": "ok"}


app.include_router(api_router, prefix=settings.api_v1_prefix)
app.include_router(claude_code_router, prefix=settings.api_v1_prefix)
app.include_router(t3_code_router, prefix=settings.api_v1_prefix)
app.include_router(analytics_router, prefix=f"{settings.api_v1_prefix}/analytics")
app.include_router(datasources_router, prefix=f"{settings.api_v1_prefix}/datasources")
