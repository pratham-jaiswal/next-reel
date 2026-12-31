export interface ApiRequest {
  method?: string
  headers: Record<string, string | string[] | undefined>
  body?: unknown
  query: Record<string, string | string[] | undefined>
}

export interface ApiResponse {
  setHeader(name: string, value: string | string[]): unknown
  status(code: number): ApiResponse
  json(body: unknown): ApiResponse
  send(body: unknown): ApiResponse
}
