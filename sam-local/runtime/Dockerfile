FROM node:22-trixie-slim
ENV LAMBDA_TASK_ROOT=/var/task
COPY node_modules /opt/ric/node_modules
RUN mkdir -p /var/runtime && printf '#!/bin/sh\nexec node /opt/ric/node_modules/aws-lambda-ric/index.mjs "$@"\n' > /var/runtime/bootstrap && chmod 755 /var/runtime/bootstrap
ENTRYPOINT ["/var/runtime/bootstrap"]
