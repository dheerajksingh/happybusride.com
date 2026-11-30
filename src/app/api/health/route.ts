import { NextResponse } from "next/server";

// ECS Fargate's ALB health check target. Deliberately doesn't touch
// Postgres/Redis — a DB blip shouldn't make the load balancer pull a
// healthy container out of rotation.
export async function GET() {
  return NextResponse.json({ status: "ok" });
}
