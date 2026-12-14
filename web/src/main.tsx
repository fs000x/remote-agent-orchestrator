import { render } from "preact";
import { initToken } from "./api";
import { App } from "./app";
import "./style.css";

// pick up `#token=…` before the first render (DESIGN-V2 §10.2)
initToken();
render(<App />, document.getElementById("app")!);
