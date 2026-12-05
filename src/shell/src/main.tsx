// The shell's page: the styles, the glass, the line to the frames, and the app in #screen.

import { render } from "@solidjs/web";
import "./styles/base.css";
import "./styles/glass.css";
import "./styles/login.css";
import "./styles/menubar.css";
import "./styles/desktop.css";
import "./styles/composer.css";
import "./styles/apps.css";
import "./styles/chat.css";
import "./styles/nc.css";
import "./styles/sheets.css";
import "./styles/roster.css";
import "./styles/overview.css";
import "./styles/phone.css";
import "./styles/pointer.css";
import "./styles/motion.css";
import "./styles/words.css";
import "./styles/settings.css";
import { App } from "./App.tsx";
import { startFrames } from "./frames/frames.ts";
import { liquid } from "./ui/glass.ts";

liquid(document.body);
startFrames();
render(() => <App />, document.getElementById("screen") as HTMLElement);
