FROM python:3.11-slim

WORKDIR /app

ENV PYTHONDONTWRITEBYTECODE=1
ENV PYTHONUNBUFFERED=1

# Install dependencies
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

# Copy all project code
COPY . .

# Expose FastAPI application port
EXPOSE 8000

# Start Uvicorn ASGI server
CMD ["uvicorn", "api.index:app", "--host", "0.0.0.0", "--port", "8000"]

