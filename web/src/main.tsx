import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { ConvexReactClient } from "convex/react";
import { ConvexAuthProvider } from "@convex-dev/auth/react";
import { api } from "../../convex/_generated/api";
import { App } from "./App";
import { Watch } from "./Watch";
import { Gift } from "./Gift";
import { Assign } from "./Assign";
import { Session } from "./Session";
import "./styles.css";

const convex = new ConvexReactClient(import.meta.env.VITE_CONVEX_URL as string);

const watchToken = location.pathname.match(/^\/watch\/([\w-]{30,100})\/?$/)?.[1] ?? null;
const giftToken = location.pathname.match(/^\/gift\/([\w-]{20,64})\/?$/)?.[1] ?? null;
const assignToken = location.pathname.match(/^\/assign\/([\w-]{30,100})\/?$/)?.[1] ?? null;
const sessionToken = location.pathname.match(/^\/session\/([\w-]{20,64})\/?$/)?.[1] ?? null;

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ConvexAuthProvider
      client={convex}
      api={{ refreshSession: api.auth.refreshSession, signOut: api.auth.signOut, isAuthenticated: api.auth.isAuthenticated }}
    >
      {/* A watch link (convex/watch.ts) needs no account: it shows only what the link allows. */}
      {watchToken ? <Watch token={watchToken} /> : giftToken ? <Gift token={giftToken} /> : assignToken ? <Assign token={assignToken} /> : sessionToken ? <Session token={sessionToken} /> : <App />}
    </ConvexAuthProvider>
  </StrictMode>,
);
