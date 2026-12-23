# Pinned to the image the production server last built with (23 Dec 2026), so
# its build cache covers the package install below, as for Node in
# apps/add_frontend/Dockerfile. When the tag moves upstream (it did on 23 Dec),
# the server must download every package again, after its hour-long backup.
# Move this digest only together with a deploy that is known to reach PyPI.
FROM python:3.12-slim@sha256:d348349087e79cfc52b4a3eda389c62ff9cee8f71f01cafb9e0f4e3e7eb70c14 AS runtime

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_DEFAULT_TIMEOUT=120 \
    PYTHONPATH=/app/apps/add_backend

RUN addgroup --system add && adduser --system --ingroup add add
WORKDIR /app

COPY apps/add_backend/requirements.txt ./requirements.txt
RUN pip install --retries 5 --timeout 120 -r requirements.txt
COPY apps/add_backend ./apps/add_backend

USER add
EXPOSE 8096

CMD ["uvicorn", "zk_add.web:app", "--host", "0.0.0.0", "--port", "8096", "--proxy-headers", "--ws-ping-interval", "20", "--ws-ping-timeout", "60", "--ws", "zk_add.ws_protocol:DiagnosticWebSocketProtocol"]
