# The agent's image, plus the test's certificate authority: in the system's store for git and curl,
# and for Node programs. Nothing else differs from the released one.
ARG AGENT_IMAGE
FROM ${AGENT_IMAGE}
USER root
COPY ca.crt /usr/local/share/ca-certificates/forge-e2e.crt
RUN update-ca-certificates
ENV NODE_EXTRA_CA_CERTS=/usr/local/share/ca-certificates/forge-e2e.crt
USER node
