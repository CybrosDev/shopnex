import { createFileRoute } from '@tanstack/react-router'
import { mcp } from '@/mcp/server'

const handler = ({ request }: { request: Request }) => mcp.fetch(request)

export const Route = createFileRoute('/api/mcp/$')({
  server: { handlers: { GET: handler, POST: handler, DELETE: handler, OPTIONS: handler } },
})
