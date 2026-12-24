import { NextRequest, NextResponse } from "next/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function getBackendBaseUrl(): string {
  // Read at RUNTIME so Docker Compose service names (http://backend:5000) work properly
  return (process.env.INTERNAL_API_URL || "http://localhost:5000").replace(/\/+$/, "");
}

async function proxy(req: NextRequest, context: { params: { path: string[] } }) {
  const pathSegments = context.params?.path || [];
  const subPath = pathSegments.join("/");
  const targetUrl = `${getBackendBaseUrl()}/api/${subPath}${req.nextUrl.search}`;

  const forwardHeaders = new Headers();
  const allowedForward = [
    "content-type",
    "cookie",
    "authorization",
    "idempotency-key",
    "x-request-id",
    "accept",
  ];
  for (const name of allowedForward) {
    const val = req.headers.get(name);
    if (val) forwardHeaders.set(name, val);
  }

  const init: RequestInit = {
    method: req.method,
    headers: forwardHeaders,
    redirect: "manual",
  };

  if (req.method !== "GET" && req.method !== "HEAD") {
    const bodyBuffer = await req.arrayBuffer();
    if (bodyBuffer.byteLength > 0) {
      init.body = bodyBuffer;
    }
  }

  try {
    const backendRes = await fetch(targetUrl, init);
    const resHeaders = new Headers();
    backendRes.headers.forEach((value, key) => {
      const k = key.toLowerCase();
      if (["content-encoding", "transfer-encoding", "connection"].includes(k)) return;
      resHeaders.append(key, value);
    });

    return new NextResponse(backendRes.body, {
      status: backendRes.status,
      headers: resHeaders,
    });
  } catch {
    return NextResponse.json(
      {
        success: false,
        error: {
          code: "BACKEND_UNAVAILABLE",
          message: "Unable to reach the backend API server.",
        },
      },
      { status: 502 }
    );
  }
}

export async function GET(req: NextRequest, context: { params: { path: string[] } }) {
  return proxy(req, context);
}
export async function POST(req: NextRequest, context: { params: { path: string[] } }) {
  return proxy(req, context);
}
export async function PUT(req: NextRequest, context: { params: { path: string[] } }) {
  return proxy(req, context);
}
export async function PATCH(req: NextRequest, context: { params: { path: string[] } }) {
  return proxy(req, context);
}
export async function DELETE(req: NextRequest, context: { params: { path: string[] } }) {
  return proxy(req, context);
}
export async function OPTIONS(req: NextRequest, context: { params: { path: string[] } }) {
  return proxy(req, context);
}
