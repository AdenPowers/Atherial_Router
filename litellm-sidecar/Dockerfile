FROM python:3.13-slim AS wallet-dependencies
RUN python -m pip install --no-cache-dir --target /opt/atheria/wallet-dependencies pg8000==1.31.5 scramp==1.4.6

FROM us-central1-docker.pkg.dev/just-looking-472401/cloud-run-source-deploy/litellm-runtime@sha256:b65807b70cc728c8ed232da31099a3a96da7f8126a3aff4003fad4caa98ed344
COPY --from=wallet-dependencies /opt/atheria/wallet-dependencies /opt/atheria/wallet-dependencies
COPY registry_server.py wallet_store.py /opt/atheria/
