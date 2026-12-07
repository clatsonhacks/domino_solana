import type React from "react"
import type { Metadata } from "next"
import { IBM_Plex_Sans, IBM_Plex_Mono, Bebas_Neue } from "next/font/google"
import { SmoothScroll } from "@/components/smooth-scroll"
import { Providers } from "@/components/providers"
import { SiteHeader } from "@/components/site-header"
import { AskAgent } from "@/components/ask-agent"
import "./globals.css"

const ibmPlexSans = IBM_Plex_Sans({ weight: ["400", "500", "600", "700"], subsets: ["latin"], variable: "--font-ibm-plex-sans" })
const ibmPlexMono = IBM_Plex_Mono({ weight: ["400", "500"], subsets: ["latin"], variable: "--font-ibm-plex-mono" })
const bebasNeue = Bebas_Neue({ weight: "400", subsets: ["latin"], variable: "--font-bebas" })

export const metadata: Metadata = {
  title: "Domino: trade the chain, not the event",
  description:
    "Prediction markets on chains of linked events, on Solana. One market maker prices every path; when an event settles, everything after it reprices.",
  icons: { icon: "/icon.svg" },
}

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="en" className="dark bg-background">
      <body className={`${ibmPlexSans.variable} ${bebasNeue.variable} ${ibmPlexMono.variable} font-sans antialiased overflow-x-clip`}>
        <div className="noise-overlay" aria-hidden="true" />
        <Providers>
          <SiteHeader />
          <SmoothScroll>{children}</SmoothScroll>
          <AskAgent />
        </Providers>
      </body>
    </html>
  )
}
