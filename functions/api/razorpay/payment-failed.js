const CORS_HEADERS = {
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type"
};

function getCorsHeaders(request) {
  const origin = request.headers.get("Origin");
  if (!origin) return { ...CORS_HEADERS };
  return {
    ...CORS_HEADERS,
    "Access-Control-Allow-Origin": origin,
    Vary: "Origin"
  };
}

export async function onRequestOptions({ request }) {
  return new Response(null, {
    status: 204,
    headers: getCorsHeaders(request)
  });
}

export async function onRequestPost({ request }) {
  return new Response(JSON.stringify({ recorded: true }), {
    status: 200,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      ...getCorsHeaders(request)
    }
  });
}
