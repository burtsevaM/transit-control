import type { Metadata } from "next";
import type { ReactNode } from "react";
import "mapbox-gl/dist/mapbox-gl.css";
import "./globals.css";
import { Workspace } from "@/components/workspace";

export const metadata: Metadata = {
  title: "Маршрут",
  description: "Симулятор телематики и контроль выполнения маршрутов в Сургуте",
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="ru">
      <body>
        <Workspace>{children}</Workspace>
      </body>
    </html>
  );
}
