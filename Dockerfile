FROM python:3.12-slim
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY server.py api.py ./
USER nobody
ENV HOME=/tmp PORT=8000 HOST=0.0.0.0
CMD ["python", "server.py", "--http"]
