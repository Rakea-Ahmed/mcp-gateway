// Seed the registry with the blueprint projects. rootPath defaults assume the
// workspaces mount under /workspaces/<id> in the container.
import { PrismaClient } from "@prisma/client";

const db = new PrismaClient();

const projects = [
  { id: "buul", name: "Buul" },
  { id: "easy-mfi", name: "Easy MFI" },
  { id: "sarraf", name: "Sarraf Exchange" },
  { id: "rayah-hr", name: "Rayah HR" },
  { id: "generex", name: "Generex" },
];

for (const p of projects) {
  await db.project.upsert({
    where: { id: p.id },
    create: { ...p, rootPath: `/workspaces/${p.id}` },
    update: {},
  });
  console.log("seeded", p.id);
}

await db.$disconnect();
