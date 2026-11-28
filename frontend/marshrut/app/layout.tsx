import type { Metadata, Viewport } from "next";
import type { ReactNode } from "react";
import "maplibre-gl/dist/maplibre-gl.css";
import "./globals.css";
import { Workspace } from "@/components/workspace";

export const metadata: Metadata = {
  title: "Маршрут",
  description: "Симулятор телематики и контроль выполнения маршрутов в Сургуте",
};

export const viewport: Viewport = {
  colorScheme: "light dark",
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="ru" data-atmosphere="dusk" suppressHydrationWarning>
      <body>
        <Workspace>{children}</Workspace>
      </body>
    </html>
  );
}
